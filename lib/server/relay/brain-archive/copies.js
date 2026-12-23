const { cleanForBrain } = require("./privacy");
const { clip } = require("./render");

// While a store of OpenClaw's secrets cannot be read, the archive saves no
// page (index.js). It keeps a copy of what it would have saved then: every
// text of the conversation, already masked with the secrets it knows, in
// archive.db. The page is made from the copies later, so a key taken out of
// its file during the wait is not saved in clear.
//
// Two sources can share an id, so the later ones are numbered.
function* numbered(sources) {
  const seen = new Map();
  for (const source of sources) {
    const count = seen.get(source.id) || 0;
    seen.set(source.id, count + 1);
    source.copyId = count ? source.id + "~" + count : source.id;
    yield source;
  }
}

const hasText = (source) => source.block === undefined;

// A copy is good while the text it was made from is as long as it was. A text
// that changed counts for as long as the conversation is looked at again; after
// that the copy stays, as a saved page would.
const isCurrent = (copy, source, isSettled) => isSettled || copy.chars === source.text.length;

const makeCopy = (source, { maskText }) => ({ id: source.copyId, chars: source.text.length, text: cleanForBrain(clip(source.text), { maskText }).text });

const withCopy = (source, copy) => ({ ...source, text: copy.text, isCopy: true });

module.exports = { numbered, hasText, isCurrent, makeCopy, withCopy };
