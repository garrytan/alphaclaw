const crypto = require("crypto");
const { cleanForBrain } = require("./privacy");
const { clip } = require("./render");

// While a store of OpenClaw's secrets cannot be read, the archive saves no
// page (index.js). It keeps a copy of every text of the conversations that
// wait, masked with the secrets it knows then, in archive.db. From then on
// their pages show no more of a text than its copy does, so a key taken out
// of its file during the wait, or after it, is not saved in clear. The copies
// stay: such a conversation can hold a message on another page than it would
// have without the wait, and so write it again later.

// Tells apart two texts with the same id, and a text that changed. Too short
// to work the text out from.
const markOf = (text) => text.length + ":" + crypto.createHash("sha256").update(text).digest("hex").slice(0, 4);

// Whether every word of a text is also on its copy, as often. What is hidden
// does not count.
const kWord = /[^\s"'=:]+/g;
const showsNoMore = (text, copy) => {
  const left = new Map();
  for (const word of copy.match(kWord) || []) left.set(word, (left.get(word) || 0) + 1);
  for (const word of text.match(kWord) || []) {
    if (word === "***") continue;
    const count = left.get(word) || 0;
    if (!count) return false;
    left.set(word, count - 1);
  }
  return true;
};

// The copies of one conversation. isSettled: it is no longer looked at again
// on its own, so a text that changed since keeps the wording of its copy, as a
// saved page would.
const openCopies = ({ store, conversationId, isSettled, isOnly }) => {
  let pending = [];
  // A session row can get the id another one had when that one goes, so its
  // copy is looked for under every id before the text counts as changed.
  const find = (source, mark) => {
    const rows = store.listCopies(conversationId, source.id);
    const same = rows.find((row) => row.mark === mark) || (rows.length ? store.findCopy(conversationId, mark) : null);
    return same || (isSettled && rows.length === 1 && isOnly(source) ? rows[0] : null);
  };
  return {
    pending: () => pending.length,
    flush: () => {
      if (pending.length) store.putCopies(conversationId, pending);
      pending = [];
    },
    // The source's cleaned text, its copy made or brought up to date.
    clean: (source, options) => {
      const mark = markOf(source.text);
      const copy = find(source, mark);
      let text = copy?.mark === mark || !copy ? cleanForBrain(clip(source.text), options).text : null;
      if (copy && text !== copy.text && (text === null || !showsNoMore(text, copy.text))) text = cleanForBrain(copy.text, { ...options, isClipped: true }).text;
      if (text !== copy?.text) pending.push({ id: source.id, mark: copy?.mark || mark, at: source.id.startsWith("m:") ? Date.parse(source.at) : null, text, isOnly: isOnly(source) });
      return text;
    },
  };
};

module.exports = { openCopies, showsNoMore };
