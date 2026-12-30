// alphaclaw relay names [--json]
// alphaclaw relay name <id> "<name>" | --clear
//
// The box operator's way to the display names the owner sees for relay
// connections (lib/server/relay/display-names.js); the owner sets the same
// names on the Relay page. It works on relay/bridge.db, which the server
// reads at each use, so no restart is needed. Run it as the user AlphaClaw
// runs as.
const fs = require("fs");

const kUsage = 'usage: alphaclaw relay names [--json]\n       alphaclaw relay name <id> "<name>"\n       alphaclaw relay name <id> --clear\n';

const readRows = ({ file, sql, fsModule }) => {
  if (!fsModule.existsSync(file)) return [];
  const { DatabaseSync } = require("node:sqlite");
  let db = null;
  try {
    db = new DatabaseSync(file, { readOnly: true, timeout: 5000 });
    return db.prepare(sql).all();
  } catch {
    return [];
  } finally {
    db?.close();
  }
};

// Every connection this box has a name, a message or a binding for.
const listConnections = ({ store, paths, fsModule }) => {
  const found = new Map();
  const add = (agent, fields = {}) => {
    const id = String(agent || "").toLowerCase();
    if (id) found.set(id, { id, name: null, thread: null, ...found.get(id), ...fields });
  };
  for (const { sender } of readRows({ file: paths.bridgeDb, sql: "SELECT DISTINCT sender FROM relay_messages", fsModule })) add(sender);
  for (const row of readRows({ file: paths.remoteDb, sql: "SELECT agent, thread_code FROM relay_bindings", fsModule })) add(row.agent, { thread: row.thread_code || null });
  for (const { agent, name } of store.names.list()) add(agent, { name });
  return [...found.values()].sort((a, b) => a.id.localeCompare(b.id));
};

const runRelayNamesCommand = ({ argv = [], rootDir, json = false, write = (text) => process.stdout.write(text), fsModule = fs }) => {
  const [action, ...args] = argv;
  const clear = args.includes("--clear");
  const words = args.filter((arg) => !["--clear", "--json"].includes(arg));
  const setting = action === "name";
  if (setting ? words.length !== (clear ? 1 : 2) : action !== "names" || words.length || clear) {
    write(json ? JSON.stringify({ ok: false, code: "usage" }) + "\n" : kUsage);
    return 2;
  }
  const { relayPaths } = require("../server/relay/constants");
  const { openBridgeStore } = require("../server/relay/bridge-store");
  const { cleanDisplayName, toRelayAgentId } = require("../server/relay/display-names");
  const paths = relayPaths(rootDir);
  if (!fsModule.existsSync(paths.bridgeDb)) {
    write(json ? JSON.stringify({ ok: false, code: "relay_not_started" }) + "\n" : "The relay has not run on this box yet (" + paths.bridgeDb + " is missing).\n");
    return 1;
  }
  const id = setting ? toRelayAgentId(words[0]) : null;
  const { name, error } = setting && !clear ? cleanDisplayName(words[1]) : { name: "" };
  if (setting && (!id || error)) {
    write((id ? error : "That is not a relay agent name.") + "\n");
    return 2;
  }
  const store = openBridgeStore({ dbPath: paths.bridgeDb, fsModule });
  try {
    const connections = listConnections({ store, paths, fsModule });
    if (!setting) {
      if (json) write(JSON.stringify({ ok: true, connections }) + "\n");
      else if (!connections.length) write("No relay connections yet.\n");
      else for (const row of connections) write(row.id + "  " + (row.name || "Unnamed") + (row.thread ? "  (" + row.thread + ")" : "") + "\n");
      return 0;
    }
    if (name) store.names.set(id, name, "cli");
    else store.names.clear(id);
    write(name ? id + " is now shown as: " + name + "\n" : id + " has no display name now.\n");
    if (name && !connections.some((row) => row.id === id)) write("Note: no message or binding from " + id + " is on this box yet; check the id.\n");
    return 0;
  } finally {
    store.close();
  }
};

module.exports = { runRelayNamesCommand };
