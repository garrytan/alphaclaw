const { codeSpan, plainText } = require("./code-span");

// Display names of relay connections: what the owner reads instead of an
// agent id such as capy-1a2b3c4d5e6f. Kept in bridge.db (bridge-store.js
// names, never pruned) and shown only: relay names, keys, grants, bindings,
// the audit log and server logs keep the id. A signed-in person sets one on
// the Relay page (routes/relay.js), the box operator with
// `alphaclaw relay name`; a connection has no way to name itself. Read at
// each use, so a new name shows without a restart.
const kMaxNameChars = 80;
const kAgentIdPattern = /^[a-z0-9][a-z0-9_.-]{0,63}$/;
const kReservedIds = new Set(["constructor", "prototype"]);
const kThreadCodePattern = /^[A-Z][A-Z0-9]{1,15}-[0-9]{1,9}$/;

const toRelayAgentId = (value) => {
  const id = typeof value === "string" ? value.trim().replace(/^@/, "").toLowerCase() : "";
  return kAgentIdPattern.test(id) && !kReservedIds.has(id) ? id : null;
};

// One line of plain text: line breaks and control characters become spaces,
// invisible format characters (text direction, zero width) go away, except
// the joiner emoji need. { name } or { error }; an empty name clears.
const cleanDisplayName = (value) => {
  if (typeof value !== "string") return { error: "The name must be text." };
  const name = value
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/[\p{Cs}\p{Cf}]/gu, (ch) => (ch === "\u200d" ? ch : ""))
    .replace(/\s+/g, " ")
    .trim();
  if ([...name].length > kMaxNameChars) return { error: "The name can have at most " + kMaxNameChars + " characters." };
  return { name };
};

// Who a connection is, for the owner: the display name, else the Capy thread
// code its binding was attested with, else "Unnamed" and the id. A failing
// lookup never holds a message back.
const createRelayLabels = ({ getStore, resolveThread = () => null }) => {
  const attempt = (read) => {
    try {
      return read() || null;
    } catch {
      return null;
    }
  };
  const describe = (agent) => {
    const id = String(agent || "");
    const name = attempt(() => getStore()?.names.get(id));
    const thread = String(attempt(() => resolveThread(id)) || "").trim() || null;
    const code = thread && kThreadCodePattern.test(thread) ? thread : null;
    return { id, name, thread, code, title: name || code };
  };
  // House format, for messages the transports render.
  const markup = (agent) => {
    const { id, title } = describe(agent);
    return title ? "*" + plainText(title) + "*" : "Unnamed " + codeSpan(id);
  };
  return { describe, markup };
};

module.exports = { createRelayLabels, cleanDisplayName, toRelayAgentId, kMaxNameChars, kThreadCodePattern };
