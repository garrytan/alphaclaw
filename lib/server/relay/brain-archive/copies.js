const crypto = require("crypto");
const { cleanForBrain } = require("./privacy");
const { clip } = require("./render");

// Masked copies of a conversation's texts, in archive.db. From the first one
// on, its pages show no more of a text than its copy does, so a key taken out
// of its file later is not saved in clear. A conversation gets them when
// - it waits for a store of OpenClaw's secrets that cannot be read (index.js),
// - one of its texts has more hidden than settings outside those stores would
//   hide, which makes its pages break at other messages than without it, or
// - its page was refused.
// The pages of any other conversation follow the settings as they are.

// Tells apart two texts with the same id, and a text that changed. Too short
// to work the text out from.
const markOf = (text) => text.length + ":" + crypto.createHash("sha256").update(text).digest("hex").slice(0, 4);

// Whether every word of a text is also on its copy, as often. What is hidden
// does not count, nor do marks around it.
const wordsOf = (text) => text.split(/\*\*\*|[\s"'=:]+/).filter((word) => /[\p{L}\p{N}]/u.test(word) || word.length >= 6);
const showsNoMore = (text, copy) => {
  const left = new Map();
  for (const word of wordsOf(copy)) left.set(word, (left.get(word) || 0) + 1);
  for (const word of wordsOf(text)) {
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
      if (text !== copy?.text || copy.id !== source.id) pending.push({ id: source.id, mark: copy?.mark || mark, at: Date.parse(source.at), text, isOnly: isOnly(source) });
      return text;
    },
  };
};

module.exports = { openCopies, showsNoMore };
