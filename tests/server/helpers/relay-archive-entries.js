const { byTime, listSources, toEntry } = require("../../../lib/server/relay/brain-archive/render");

// A conversation's entries, all cleaned in one go.
const buildEntries = ({ boxAgent, messages, sessionRows, maskText }) => {
  const results = [...listSources({ boxAgent, messages, sessionRows })].sort(byTime).map((source) => toEntry(source, { maskText }));
  return {
    entries: results.map((result) => result.entry).filter(Boolean),
    withheld: [...new Set(results.flatMap((result) => [...result.withheld]))].sort(),
  };
};

module.exports = { buildEntries };
