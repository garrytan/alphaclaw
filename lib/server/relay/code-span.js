// Owner notices are house format, which each transport turns into links and
// bold. Text a remote agent wrote rides a code span, but Slack mints
// [label](url) links and reads raw <url|label> and <!channel> inside one too,
// so the span also swaps [ ] < > for lookalikes no transport acts on. Discord's
// formatter doubles every *x* (code spans included), so * is swapped too.
const kCodeSpanSwaps = Object.freeze({ "[": "(", "]": ")", "<": "\u2039", ">": "\u203a", "*": "\u2217" });

// The same swaps for a value that is shown as plain or bold text.
const plainText = (value) => String(value ?? "").replace(/[`\r\n]/g, "'").replace(/[[\]<>*]/g, (ch) => kCodeSpanSwaps[ch]);

const codeSpan = (value, { empty = "" } = {}) => "`" + (plainText(value) || empty) + "`";

module.exports = { codeSpan, plainText };
