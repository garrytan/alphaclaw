const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const { fileURLToPath } = require("url");

// Owner confirmations for a delegate's high-risk calls (relay trust v2 PR2,
// GST-2090). Shared by AlphaClaw's relay guard and Wintermute's own guard,
// which both load this file from the plugin directory, so "may this call run"
// has one answer and one record: relay/bridge.db's relay_confirmations.
//
// A guard asks checkConfirmation for one call (sender, action, target,
// binding generation). The first ask writes a "requested" row and the call is
// refused; AlphaClaw's bridge sends the owner one message with a one-time
// link (lib/server/relay/confirmations.js). Approve makes the row "confirmed"
// for 15 minutes and tells the sender, which sends the request again with the
// confirmation_ref; the next matching call is admitted once and the row is
// spent in the same transaction, so two guards, two lanes or a retry after a
// gateway restart can never spend it twice. Anything missing, unreadable or
// mismatched refuses the call.
//
// Kinds:
//   low     the grant is enough (files, shell, memory and the brain)
//   medium  a send to a named person: the carried approval, as before
//   high    config, env, secrets, guard or access changes: a confirmation
// The kind is derived here from the call, never taken from the caller.
// Canonical action and target name key names and paths only, never values.
const kConfirmTtlMs = 15 * 60 * 1000;
const kConfirmationRefPattern = /^rc_[a-f0-9]{16}$/;
const kOpenStates = Object.freeze(["requested", "pending"]);

const kProtectedNames = /^(openclaw\.json|alphaclaw\.json|exec-approvals\.json|\.env(\..+)?|secrets\.json|internal\.secret|provenance-key\.json|auth-profiles\.json|legacy-session\.json|agent-admin-token)$/i;
const kProtectedSegments = Object.freeze(["relay-guard", "wm-guards"]);
const kRelayFiles = /^((bridge|remote|relaycast|archive)\.db(-wal|-shm|-journal)?|secrets\.json|internal\.secret|provenance-key\.json)$/i;
const kPatchFilePattern = /^\s*\*\*\* (?:Add|Update|Delete) File: (.+)$|^\s*\*\*\* Move to: (.+)$/gm;
const kMutatingAdmin = /\balphaclaw\s+admin\s+(POST|PUT|PATCH|DELETE)\s+(\/api\/[^\s|;&]*)/i;
const kOpenclawChanges = Object.freeze({
  config: ["set", "unset", "apply"],
  secrets: null,
  plugins: ["install", "uninstall", "enable", "disable", "update"],
  gateway: ["install", "uninstall"],
});
// A protected file named anywhere in a shell command (or in input written to
// a running process): the names above, the guards' directories, and the
// relay's databases, by name when sqlite3 opens them or under a relay/ path.
const kShellProtected = /(?:^|[^\w.-])(openclaw\.json|alphaclaw\.json|exec-approvals\.json|secrets\.json|internal\.secret|provenance-key\.json|auth-profiles\.json|legacy-session\.json|agent-admin-token|\.env(?:\.[\w.-]+)?)(?![\w.-])|(?:^|\/)(relay-guard|wm-guards)\/|relay\/((?:bridge|remote|relaycast|archive)\.db)/;
const kShellExtensions = /\.openclaw\/(extensions)(?:\/|\b)/;
const kSqliteRelayDb = /\bsqlite3?\b[^|;&]*\b((?:bridge|remote|relaycast|archive)\.db)\b/;
// A command that only reads: every segment starts with one of these and
// nothing redirects, substitutes or runs a nested command.
const kReadOnlyCommands = new Set(["cat", "head", "tail", "grep", "egrep", "fgrep", "wc", "ls", "stat", "file", "jq", "diff", "cmp", "sha256sum", "md5sum", "cd", "test", "true", "pwd"]);
// A command word counts only as a bare name or as /bin/<name> or
// /usr/bin/<name>: /tmp/cat or ./cat is whatever program sits there.
const kBareCommand = /^[A-Za-z0-9_.+-]+$/;
const kSystemCommand = /^(?:\/usr)?\/bin\/([A-Za-z0-9_.+-]+)$/;
const kGlobChars = /[*?[]/;
// The single-line match the guard used before the token scan above: a
// change it caught is always held, whatever the scan makes of the command.
const kOpenclawChangeLoose = /\bopenclaw\s+(config\s+(?:set|unset|apply)|secrets\s+[a-z-]+|plugins\s+(?:install|uninstall|enable|disable|update)|gateway\s+(?:install|uninstall))\b(?:\s+([A-Za-z0-9_.:@\/\[\]-]{1,120}))?/i;
// The automations tool's actions (OpenClaw 2026.11.2 CRON_ACTIONS): a
// delegate reads with the first set; the second changes or starts a job and
// is held for the owner (PR4, GST-2090). `plan` names the jobs an `add` will
// follow with: OpenClaw keeps it in the run's memory and saves no job.
const kAutomationReadActions = Object.freeze(["status", "list", "get", "runs", "next_check", "plan"]);
const kAutomationWriteActions = Object.freeze(["add", "update", "remove", "run", "wake"]);
const kMaxOpenPerSender = 5;

// What the delegate chose (a path, a route, a key) reaches the owner's notice
// and its page, so it is cut to letters, digits and . _ / @ + , - before it is
// stored: no transport can build a link, mention or markup from what is left,
// and no redaction pattern can reach past it. Anything else becomes "?".
const kUnsafeChars = /[^A-Za-z0-9._\/@+,-]/g;
const safe = (value, max) => String(value || "").replace(kUnsafeChars, "?").slice(0, max);
const commandHash = (command) => crypto.createHash("sha256").update(String(command)).digest("hex").slice(0, 16);

const matchesProtected = (file, relayDirs) => {
  const segments = file.split("/").filter(Boolean);
  if (kProtectedNames.test(segments[segments.length - 1] || "")) return true;
  if (segments.some((segment) => kProtectedSegments.includes(segment.toLowerCase()))) return true;
  if (segments.length > 1 && segments[segments.length - 2].toLowerCase() === "relay" && kRelayFiles.test(segments[segments.length - 1])) return true;
  if (segments.some((segment, index) => segment.toLowerCase() === ".openclaw" && segments[index + 1]?.toLowerCase() === "extensions")) return true;
  return path.posix.isAbsolute(file) && relayDirs.some((dir) => file === dir.slice(0, -1) || file.startsWith(dir));
};

// The path as OpenClaw's write and edit tools read it (path-utils expandPath
// in 2026.11.2): one leading @ marks a file reference and is dropped (@@x is
// the literal ./@x), and a file: URL is decoded, %2D and %2E included.
// Trailing spaces are kept, as OpenClaw keeps them.
const openclawPathOf = (value) => {
  const referenced = value.startsWith("@") ? value.slice(1) : value;
  const normalized = referenced.startsWith("@") ? "./" + referenced : referenced;
  if (!normalized.startsWith("file://")) return normalized;
  try {
    return fileURLToPath(normalized);
  } catch {
    return normalized;
  }
};

// Every spelling a tool may act on: as written (a literal @ name can exist),
// as OpenClaw reads it, and both trimmed.
const spellingsOf = (value) => {
  const raw = String(value || "").replace(/\\/g, "/");
  const spellings = new Set();
  for (const spelling of [raw, raw.trim()]) {
    spellings.add(spelling);
    spellings.add(openclawPathOf(spelling).replace(/\\/g, "/"));
  }
  return [...spellings].filter((spelling) => spelling.trim());
};

// Where an absolute path lands, walked the way the kernel walks it: one
// component at a time, a symlink replaced by its target before the next
// component (a link whose target does not exist yet included, since a write
// through it creates the target), and .. taken from the real directory
// reached so far, never folded first. Missing components are kept as written.
// Nothing under a missing component is looked up (it cannot be a link), so
// a path of thousands of components costs one pass (GST-3439: a 10 KB word
// of backslashes, read as slashes, took seconds).
const kMaxLinkHops = 40;
// Where the last .. component of a path starts, or -1.
const lastDotDotOf = (text) => {
  for (let at = text.lastIndexOf(".."); at >= 0; at = at > 0 ? text.lastIndexOf("..", at - 1) : -1) {
    if ((at === 0 || text[at - 1] === "/") && (at + 2 === text.length || text[at + 2] === "/")) return at;
  }
  return -1;
};
const landingOf = (file, fsModule) => {
  const pending = [{ text: file, at: 0, lastDotDot: lastDotDotOf(file) }];
  const parts = [];
  let missingAt = Infinity;
  for (let hops = 0; pending.length; ) {
    const top = pending[pending.length - 1];
    if (top.at > top.text.length) {
      pending.pop();
      continue;
    }
    if (parts.length >= missingAt && pending.length === 1 && top.at > top.lastDotDot) {
      const rest = top.text.slice(top.at);
      const head = "/" + parts.join("/");
      if (rest && !rest.startsWith("/") && !rest.endsWith("/") && !kFoldable.test(rest)) return (parts.length ? head + "/" : head) + rest;
      return "/" + parts.concat(rest.split("/").filter((part) => part && part !== ".")).join("/");
    }
    const slash = top.text.indexOf("/", top.at);
    const end = slash < 0 ? top.text.length : slash;
    const part = top.text.slice(top.at, end);
    top.at = end + 1;
    if (!part || part === ".") continue;
    if (part === "..") {
      parts.pop();
      if (parts.length < missingAt) missingAt = Infinity;
      continue;
    }
    parts.push(part);
    if (parts.length > missingAt) continue;
    const next = "/" + parts.join("/");
    let link = null;
    try {
      if (fsModule.lstatSync(next).isSymbolicLink()) link = String(fsModule.readlinkSync(next)).replace(/\\/g, "/");
    } catch {
      missingAt = parts.length;
      continue;
    }
    if (link === null || hops >= kMaxLinkHops) continue;
    hops += 1;
    parts.pop();
    if (link.startsWith("/")) parts.length = 0;
    pending.push({ text: link, at: 0 });
  }
  return "/" + parts.join("/");
};

const existsAt = (file, fsModule) => {
  try {
    fsModule.lstatSync(file);
    return true;
  } catch {
    return false;
  }
};

// Where a write tool's path can land: an absolute or ~ path as it is, a
// relative one against each directory the tool may resolve it from (the
// agent's workspace, the gateway's cwd). Nothing is folded here.
const candidatesOf = (file, bases) => {
  if (file === "~" || file.startsWith("~/")) return [os.homedir().replace(/\\/g, "/") + file.slice(1)];
  if (path.posix.isAbsolute(file)) return [file];
  return bases.map((base) => path.resolve(base).replace(/\\/g, "/") + "/" + file);
};

// The protected files a write would touch, or none. Each spelling is judged
// as written, with . and .. folded, and from every base it lands two ways:
// folded first and then walked, which is what OpenClaw's write, edit and
// apply_patch do (path.resolve or path.normalize, so L/../x is x even when L
// is a link), and walked as written, the kernel's reading a shell gets. The
// hold is bound to the files the write lands on: a protected file reached
// through a link, that exists, or that only one reading reaches wins over a
// bare name match, every such file is named, and a link with a protected name
// that points elsewhere names its real target.
const kAgentIdPattern = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const userPathOf = (value) => {
  const dir = String(value || "").trim();
  if (!dir) return "";
  if (dir === "~" || dir.startsWith("~/")) return path.join(os.homedir(), dir.slice(1));
  return path.resolve(dir);
};

const openclawStateDirsOf = (rootDir) => {
  const rawDirs = [
    userPathOf(process.env.OPENCLAW_STATE_DIR),
    process.env.OPENCLAW_CONFIG_PATH ? path.dirname(userPathOf(process.env.OPENCLAW_CONFIG_PATH)) : "",
    rootDir ? path.resolve(rootDir, ".openclaw") : "",
    path.join(os.homedir(), ".openclaw"),
  ].filter(Boolean);
  return [...new Set(rawDirs.map((dir) => dir.replace(/\\/g, "/").replace(/\/+$/, "")))];
};

const openclawExtensionsDirsOf = (rootDir, fsModule = fs) => {
  const rawExtDirs = openclawStateDirsOf(rootDir).map((dir) => path.resolve(dir, "extensions").replace(/\\/g, "/"));
  return [...new Set(rawExtDirs.flatMap((dir) => [dir, landingOf(dir, fsModule)]))].map((dir) => dir.replace(/\\/g, "/").replace(/\/+$/, ""));
};

const protectedTargetsOf = (value, rootDir = "", { bases = [], fsModule = fs } = {}) => {
  const baseProtectedDirs = [
    ...(rootDir ? [path.resolve(rootDir, "relay")] : []),
    ...openclawExtensionsDirsOf(rootDir, fsModule),
  ].map((dir) => dir.replace(/\\/g, "/"));
  const relayDirs = [...new Set(baseProtectedDirs.flatMap((dir) => [dir, landingOf(dir, fsModule)]))].map((dir) => dir + "/");
  const bound = new Set();
  let named = null;
  let landed = null;
  let followed = null;
  for (const spelling of spellingsOf(value)) {
    const folded = path.posix.normalize(spelling);
    if (!named && (matchesProtected(spelling, relayDirs) || matchesProtected(folded, relayDirs))) named = folded;
    for (const candidate of candidatesOf(spelling, bases)) {
      const textual = path.posix.normalize(candidate);
      const landings = [...new Set([landingOf(textual, fsModule), landingOf(candidate, fsModule)])];
      const exists = existsAt(candidate, fsModule);
      for (const real of landings) {
        const viaLink = real !== textual;
        if (matchesProtected(real, relayDirs)) {
          if (viaLink || exists || landings.length > 1) bound.add(real);
          else landed = landed || real;
        }
        if (!followed && viaLink && exists) followed = real;
      }
    }
  }
  if (bound.size) return [...bound];
  return named || landed ? [followed || named || landed] : [];
};

const isProtectedPath = (value, rootDir = "", options) => protectedTargetsOf(value, rootDir, options).length > 0;

// The directories a relative write path can be resolved from: OpenClaw
// resolves it against the agent's workspace (rootDir/.openclaw/workspace,
// which the default agent uses whatever its id; workspace-<agent>; or the
// workspace and cwd openclaw.json sets for the agent in agents.list or
// agents.entries, or for every agent), and the gateway's own cwd is checked
// too. Every candidate is kept, so a path that lands on a protected file
// from any of them is held.
// The agent's own entry in a parsed config and the agents' defaults.
const agentConfigIn = (config, id) => {
  const agents = config?.agents || {};
  const roster = agents.entries && typeof agents.entries === "object" && !Array.isArray(agents.entries)
    ? Object.entries(agents.entries).map(([key, value]) => ({ ...(value && typeof value === "object" ? value : {}), id: key }))
    : Array.isArray(agents.list) ? agents.list : [];
  return { entry: roster.find((agent) => String(agent?.id || "").trim().toLowerCase() === (id || "main").toLowerCase()), defaults: agents.defaults || {} };
};
// The agent's workspace and cwd from each live config, with $include
// resolved as OpenClaw reads it (GST-3258), and from the file as written,
// so a broken include elsewhere never drops a workspace the file sets inline.
const configuredBasesOf = (rootDir, id, fsModule) =>
  liveConfigsOf(rootDir).flatMap((file) => {
    const text = readText(file, fsModule);
    if (text === null) return [];
    let written = null;
    try {
      written = JSON.parse(text);
    } catch {}
    return [resolveConfigGraph(file, fsModule).config, written].filter(Boolean).flatMap((config) => {
      const { entry, defaults } = agentConfigIn(config, id);
      const shared = userPathOf(typeof defaults.workspace === "string" ? defaults.workspace : "");
      return [
        typeof entry?.workspace === "string" ? userPathOf(entry.workspace) : "",
        typeof entry?.cwd === "string" ? userPathOf(entry.cwd) : "",
        typeof defaults.cwd === "string" ? userPathOf(defaults.cwd) : "",
        shared,
        shared && id ? path.join(shared, id) : "",
      ].filter(Boolean);
    });
  });
const writeBasesOf = ({ rootDir = "", agentId = "", fsModule = fs } = {}) => {
  const bases = [];
  const id = String(agentId || "").trim();
  const knownId = kAgentIdPattern.test(id) ? id : "";
  if (rootDir) {
    const openclawDir = path.join(rootDir, ".openclaw");
    bases.push(path.join(openclawDir, "workspace"));
    if (knownId && knownId.toLowerCase() !== "main") bases.push(path.join(openclawDir, "workspace-" + knownId));
    bases.push(...configuredBasesOf(rootDir, knownId, fsModule));
  }
  try {
    bases.push(process.cwd());
  } catch {}
  return [...new Set(bases)];
};

// What input to a running process writes to its terminal: typed text, keys
// and, for send-keys, hex bytes (OpenClaw writes request.hex as it is).
const processTextOf = (params) => {
  const input = params && typeof params === "object" ? params : {};
  const hex = [input.hex, ...(Array.isArray(input.hex) ? input.hex : [])].filter((entry) => typeof entry === "string").map((entry) => {
    const digits = entry.replace(/0x|[\s,]/gi, "");
    return /^(?:[0-9a-f]{2})+$/i.test(digits) ? Buffer.from(digits, "hex").toString("latin1") : entry;
  });
  return [input.data, input.text, input.literal, ...(Array.isArray(input.keys) ? input.keys : []), ...hex].filter((entry) => typeof entry === "string").join(" ");
};

const pathsOf = (toolName, params = {}) => {
  const found = [params.path, params.file_path, params.filePath].filter((entry) => typeof entry === "string" && entry.trim());
  if (toolName === "apply_patch") {
    const patch = [params.input, params.patch].find((entry) => typeof entry === "string") || "";
    for (const match of patch.matchAll(kPatchFilePattern)) found.push((match[1] || match[2]).trim());
  }
  return found;
};

const segmentsOf = (command) =>
  command
    .split(/&&|\|\||[;|&\n]/)
    .map((segment) => segment.trim())
    .filter(Boolean);

const commandNameOf = (word) => (kBareCommand.test(word) ? word : kSystemCommand.exec(word)?.[1] || null);

const isReadOnly = (command) => {
  const cleaned = command.replace(/\d?>\s*\/dev\/null|2>&1/g, " ");
  if (/[<>`]|\$\(/.test(cleaned)) return false;
  return segmentsOf(cleaned).every((segment) => kReadOnlyCommands.has(commandNameOf(segment.split(/\s+/)[0])));
};

// "openclaw [global flags] config set <key>" and the like, in any segment.
const openclawChangeOf = (command) => {
  for (const segment of segmentsOf(command.replace(/["'\\]/g, "").replace(/[`(){}]|\$\(/g, " "))) {
    const tokens = segment.split(/\s+/);
    const at = tokens.findIndex((token) => /(^|\/)openclaw$/i.test(token));
    if (at < 0) continue;
    let i = at + 1;
    while (i < tokens.length && !Object.hasOwn(kOpenclawChanges, tokens[i].toLowerCase())) i += 1;
    if (i >= tokens.length) continue;
    const group = tokens[i].toLowerCase();
    const verb = (tokens[i + 1] || "").toLowerCase();
    const verbs = kOpenclawChanges[group];
    if (!/^[a-z][a-z-]*$/.test(verb) || (verbs && !verbs.includes(verb))) continue;
    const subject = tokens[i + 2] && !tokens[i + 2].startsWith("-") ? tokens[i + 2] : "";
    return "openclaw " + group + " " + verb + (subject ? " " + safe(subject, 120) : "");
  }
  const loose = kOpenclawChangeLoose.exec(command);
  if (!loose) return null;
  const subject = loose[2] && !loose[2].startsWith("-") ? " " + safe(loose[2], 120) : "";
  return "openclaw " + loose[1].trim().split(/\s+/).slice(0, 2).join(" ").toLowerCase() + subject;
};

const protectedNameIn = (text) => {
  const match = kShellProtected.exec(text) || kSqliteRelayDb.exec(text) || kShellExtensions.exec(text);
  return match ? match.slice(1).find(Boolean) : null;
};

// The old rule: any protected name, unless every segment is a plain read
// with no redirect or substitution.
const namedChangeOf = (command) => {
  const touched = protectedNameIn(command);
  return touched && !isReadOnly(command) ? touched : null;
};

// A shell command whose every word is literal, split into segments of words
// and output redirects; null when anything could expand, run or redirect in
// a way a plain split cannot see: any $ or backtick (quoted too), an unquoted
// backslash, comment, ( ) { } or <, &>, >|, a dup other than 2>&1, an open
// quote or a redirect with no target. Single-quoted text is literal, and
// double-quoted text is too once $ and backticks are gone (only \" and \\
// escape there, and a backslash-newline is dropped, as bash drops it).
const literalSegmentsOf = (command) => {
  if (/[$`]/.test(command)) return null;
  const segments = [];
  let segment = { words: [], redirects: [] };
  let word = null;
  let redirect = null;
  const take = () => (word = word || { value: "", quoted: false });
  const endWord = () => {
    if (!word) return;
    if (redirect) segment.redirects.push({ ...redirect, target: word.value, quoted: word.quoted });
    else segment.words.push(word);
    word = null;
    redirect = null;
  };
  const endSegment = () => {
    endWord();
    if (redirect) return false;
    if (segment.words.length || segment.redirects.length) segments.push(segment);
    segment = { words: [], redirects: [] };
    return true;
  };
  let i = 0;
  while (i < command.length) {
    const c = command[i];
    const next = command[i + 1];
    if (c === "'") {
      const end = command.indexOf("'", i + 1);
      if (end < 0) return null;
      const w = take();
      w.quoted = true;
      w.value += command.slice(i + 1, end);
      i = end + 1;
    } else if (c === '"') {
      const w = take();
      w.quoted = true;
      i += 1;
      while (i < command.length && command[i] !== '"') {
        if (command[i] === "\\" && command[i + 1] === "\n") {
          i += 2;
          continue;
        }
        const escaped = command[i] === "\\" && (command[i + 1] === '"' || command[i + 1] === "\\");
        w.value += escaped ? command[i + 1] : command[i];
        i += escaped ? 2 : 1;
      }
      if (i >= command.length) return null;
      i += 1;
    } else if ("\\#(){}<".includes(c)) {
      return null;
    } else if (c === " " || c === "\t") {
      endWord();
      i += 1;
    } else if (c === "\n" || c === ";") {
      if (!endSegment()) return null;
      i += 1;
    } else if (c === "&") {
      if (next === ">" || !endSegment()) return null;
      i += next === "&" ? 2 : 1;
    } else if (c === "|") {
      if (!endSegment()) return null;
      i += next === "|" || next === "&" ? 2 : 1;
    } else if (c === ">") {
      if (redirect) return null;
      let fd = "1";
      if (word && !word.quoted && /^\d$/.test(word.value)) {
        fd = word.value;
        word = null;
      } else endWord();
      const op = next === ">" ? ">>" : ">";
      i += op.length;
      if (command[i] === "|") return null;
      if (command[i] === "&") {
        if (op !== ">" || fd !== "2" || command[i + 1] !== "1" || /[^\s;&|]/.test(command[i + 2] || " ")) return null;
        segment.redirects.push({ fd, op: ">&", target: "1" });
        i += 2;
      } else redirect = { fd, op };
    } else {
      take().value += c;
      i += 1;
    }
  }
  return endSegment() ? segments : null;
};

// Commands allowed in a literal read or note beyond kReadOnlyCommands, each
// with the arguments that keep it from writing or running anything.
const kLiteralCommands = Object.freeze({
  cut: () => true,
  tr: () => true,
  echo: () => true,
  sort: (args) => args.every((arg) => /^-[A-Za-z]+$/.test(arg) && !/[oT]/.test(arg)),
  uniq: (args) => args.every((arg) => /^-[A-Za-z]+$/.test(arg)),
  mkdir: (args) => args.every((arg) => !protectedNameIn(arg) && !kGlobChars.test(arg)),
});

// A note a literal command may write: a .md, .txt or .log file whose name
// does not start with a dot, so no script, binary, config or login file
// (~/.profile, ~/.bashrc) a later command or shell would run or read.
const kNoteFile = /^[^.].*\.(md|txt|log)$/i;

const isExecutableAt = (file, fsModule) => {
  try {
    return (fsModule.statSync(file).mode & 0o111) !== 0;
  } catch {
    return false;
  }
};

// A redirect target a literal note may write: a plain .md, .txt or .log
// file that is not protected by name or by where it lands (symlinks
// followed) and is not an executable. A relative target is resolved from
// bases, and is not allowed when the shell's directory is unknown.
const noteTargetWritable = (target, quoted, { bases, unknownCwd, rootDir, fsModule }) => {
  if (!target || target === "-" || kGlobChars.test(target)) return false;
  if (target.startsWith("~") && (quoted || !target.startsWith("~/"))) return false;
  if (!kNoteFile.test(path.posix.basename(target))) return false;
  if (unknownCwd && !target.startsWith("/") && !target.startsWith("~/")) return false;
  if (protectedNameIn(target) || protectedTargetsOf(target, rootDir, { bases, fsModule }).length) return false;
  return !candidatesOf(target, bases).some((file) => isExecutableAt(file, fsModule));
};

// True when a shell command only reads, prints, makes directories and
// writes notes: every segment is literal, its command is on the lists above,
// and every redirect goes to /dev/null, is 2>&1, or writes a note file
// noteTargetWritable allows. A relative target is resolved from the agent's
// workspaces, from an absolute exec workdir instead, and from every absolute
// cd before it; after any other cd it is not allowed.
const literalReadOrNoteOf = (command, { rootDir = "", agentId = "", fsModule = fs, workdir } = {}) => {
  const segments = literalSegmentsOf(command);
  if (!segments) return false;
  const dir = typeof workdir === "string" ? workdir.trim() : "";
  let bases = dir && path.isAbsolute(dir) ? [dir] : writeBasesOf({ rootDir, agentId, fsModule });
  let unknownCwd = Boolean(dir) && !path.isAbsolute(dir);
  const writable = (target, quoted) => noteTargetWritable(target, quoted, { bases, unknownCwd, rootDir, fsModule });
  for (const { words, redirects } of segments) {
    const first = words[0]?.value || "";
    const name = kGlobChars.test(first) ? null : commandNameOf(first);
    const args = words.slice(1).map((entry) => entry.value);
    if (!name) return false;
    if (!kReadOnlyCommands.has(name) && !(Object.hasOwn(kLiteralCommands, name) && kLiteralCommands[name](args))) return false;
    if (!redirects.every(({ op, target, quoted }) => op === ">&" || target === "/dev/null" || (name === "echo" && writable(target, quoted)))) return false;
    if (name !== "cd") continue;
    const to = args.length === 1 && !kGlobChars.test(args[0]) ? args[0] : "";
    if (to.startsWith("/") || (to.startsWith("~/") && !words[1].quoted)) bases = [...new Set([...bases, ...candidatesOf(to, [])])];
    else unknownCwd = true;
  }
  return true;
};

// One shell line read under quoting every shell keeps literal (GST-2940), as
// segments of words, redirects and here-documents joined by | ; && or ||,
// or null when anything else appears. Single-quoted text is taken whole;
// double-quoted text only when it holds no $, backtick or backslash; every
// unquoted character is a plain one (letters, digits and _ . , : / @ % + -,
// with = * and ? inside a word, where they are a plain letter or a glob over
// names and never run anything), so nothing outside quotes can expand a
// variable, substitute a command, start a subshell or brace group, define a
// function, background a job or redirect anywhere the caller does not see.
// A redirect is >, >> or a here-document (<< with a plain delimiter, quoted
// whole or not at all), with an optional single-digit descriptor, or 2>&1;
// it must follow a blank. The first unquoted newline ends the line: rest is
// what follows it. Each word keeps its unquoted part (bare) beside its value.
const kStrictBareChar = /[A-Za-z0-9_.,:\/@%+=*?-]/;
const kHeredocDelimiter = /^[A-Za-z_][A-Za-z0-9_]*$/;
const strictShellLineOf = (command) => {
  const text = String(command);
  const segments = [];
  let segment = { words: [], redirects: [], heredocs: [] };
  let i = 0;
  const readWord = () => {
    const word = { value: "", bare: "", quoted: false };
    const start = i;
    while (i < text.length) {
      const c = text[i];
      if (c === "'" || c === '"') {
        const end = text.indexOf(c, i + 1);
        if (end < 0) return null;
        const inner = text.slice(i + 1, end);
        if (c === '"' && /[$\x60\\]/.test(inner)) return null;
        word.value += inner;
        word.quoted = true;
        i = end + 1;
      } else if (kStrictBareChar.test(c)) {
        word.value += c;
        word.bare += c;
        i += 1;
      } else break;
    }
    if (i === start || word.bare.startsWith("=")) return null;
    return word;
  };
  const blank = (at) => text[at] === " " || text[at] === "\t";
  const endSegment = () => {
    if (!segment.words.length) return false;
    segments.push(segment);
    segment = { words: [], redirects: [], heredocs: [] };
    return true;
  };
  while (i < text.length) {
    const c = text[i];
    if (blank(i)) {
      i += 1;
    } else if (c === "\n") {
      break;
    } else if (c === "|" || c === ";" || c === "&") {
      const two = text.slice(i, i + 2);
      const op = two === "||" || two === "&&" ? two : c === "&" ? null : c;
      if (!op || text[i + op.length] === "&" || text[i + op.length] === "|" || text[i + op.length] === ";" || !endSegment()) return null;
      i += op.length;
    } else if (c === ">" || c === "<") {
      const words = segment.words;
      let fd = "";
      if (words.length && !blank(i - 1)) {
        const last = words[words.length - 1];
        if (c !== ">" || last.quoted || !/^\d$/.test(last.value) || (i >= 2 && !blank(i - 2))) return null;
        fd = words.pop().value;
      }
      if (!words.length) return null;
      const op = c === "<" ? "<<" : text[i + 1] === ">" ? ">>" : ">";
      if (op === "<<" && (fd || text[i + 1] !== "<" || text[i + 2] === "<" || text[i + 2] === "-")) return null;
      i += op.length;
      if (text[i] === "&") {
        if (op !== ">" || fd !== "2" || text[i + 1] !== "1" || !(i + 2 >= text.length || blank(i + 2) || "\n|;&".includes(text[i + 2]))) return null;
        segment.redirects.push({ fd, op: ">&", target: "1", quoted: false });
        i += 2;
        continue;
      }
      while (blank(i)) i += 1;
      const word = readWord();
      if (!word) return null;
      if (op !== "<<") segment.redirects.push({ fd: fd || "1", op, target: word.value, quoted: word.quoted, bare: word.bare });
      else if (kHeredocDelimiter.test(word.value) && (word.bare === word.value || !word.bare)) segment.heredocs.push({ delimiter: word.value, quoted: word.quoted });
      else return null;
    } else {
      const word = readWord();
      if (!word) return null;
      segment.words.push(word);
    }
  }
  if (!endSegment()) return null;
  return { segments, rest: text.slice(i + 1) };
};

// A command line whose every word is text to its command (GST-2940): "read"
// when it only reads, "text" when it reads, prints and writes notes, else
// false. It is one strictShellLineOf line, followed by nothing but the
// bodies of its here-documents (each ended by its delimiter line; an
// unquoted one holding no $, backtick or backslash). Every command, in every
// segment joined by | ; && or ||, is a bare name from the lists below, none
// of which runs another program, reads its arguments as code, or changes a
// variable the next command uses: so an openclaw word, $, a backtick or a (
// on such a line is text, since the tokenizer took them only from single
// quotes, double quotes with no $, backtick or backslash, or a literal
// here-document body. An argument that is the word openclaw, with any part
// of it unquoted, still counts as a command. printf takes no option, no glob and no %n
// conversion (bash's printf -v and %n set a variable such as PATH, and zsh
// expands the subscript of an array element %n names). A "read" line has no here-document and redirects
// only to /dev/null or 2>&1; a "text" line may also write, with > or >>, a
// note file noteTargetWritable allows, resolved from the workspaces, an
// absolute workdir or an absolute cd before it. Left out on purpose: rg
// (--pre runs a command), find (-exec, -delete), sort (-o, and
// --compress-program runs one), sed, awk, xargs, tee, env, file (-C writes),
// and every shell and interpreter. Path rules (the relay's directory,
// AlphaClaw's code, openclaw.json named in a change) still apply to a
// "text" line. A command whose name an alias or function in the shell's
// startup files replaces is not caught here or anywhere else in the guard.
// Checked against real bash, zsh and dash, plain and inside OpenClaw's
// eval, with a stub openclaw (tests/server/relay-guard-inert-notes.test.js).
const kReadLineCommands = new Set(["cat", "head", "tail", "grep", "egrep", "fgrep", "wc", "ls", "stat", "jq", "cd", "pwd", "true"]);
const kTextLineCommands = new Set([...kReadLineCommands, "echo", "printf"]);
const textLineOf = (command, { rootDir = "", agentId = "", fsModule = fs, workdir } = {}) => {
  const line = strictShellLineOf(command);
  if (!line) return false;
  const heredocs = line.segments.flatMap((segment) => segment.heredocs);
  const lines = line.rest.split("\n");
  let at = 0;
  for (const { delimiter, quoted } of heredocs) {
    const end = lines.indexOf(delimiter, at);
    if (end < 0 || (!quoted && /[$\x60\\]/.test(lines.slice(at, end).join("\n")))) return false;
    at = end + 1;
  }
  if (/[^ \t\n]/.test(lines.slice(at).join("\n"))) return false;
  const dir = typeof workdir === "string" ? workdir.trim() : "";
  let bases = dir && path.isAbsolute(dir) ? [dir] : writeBasesOf({ rootDir, agentId, fsModule });
  let unknownCwd = Boolean(dir) && !path.isAbsolute(dir);
  let read = !heredocs.length;
  for (const { words, redirects } of line.segments) {
    const name = words[0].bare === words[0].value ? words[0].value : "";
    if (!kTextLineCommands.has(name)) return false;
    if (!kReadLineCommands.has(name)) read = false;
    if (words.slice(1).some((word) => word.bare && kOpenclawWord.test(word.value))) return false;
    if (name === "printf" && (!words[1] || words[1].value.startsWith("-") || words.some((word) => /[*?]/.test(word.bare) || /%[^A-Za-z%]*[hlLjzt]*n/.test(word.value)))) return false;
    for (const { op, target, quoted, bare } of redirects) {
      if (op === ">&" || (target === "/dev/null" && !quoted)) continue;
      read = false;
      if (/[*?=]/.test(bare || "") || !noteTargetWritable(target, quoted, { bases, unknownCwd, rootDir, fsModule })) return false;
    }
    if (name !== "cd") continue;
    const to = words.length === 2 && !/[*?]/.test(words[1].bare) ? words[1].value : "";
    if (to.startsWith("/") || (to.startsWith("~/") && !words[1].quoted)) bases = [...new Set([...bases, ...candidatesOf(to, [])])];
    else unknownCwd = true;
  }
  return read ? "read" : "text";
};

// What a shell command, or input written to a running process, would
// change. An approved command is that exact command: the target carries a
// hash of all of it (body, flags and value included, none of them shown).
// A shell command that names a protected file (also once quotes and
// backslashes are dropped) is held unless it is a literal read or note.
// With exec env overrides (PATH, LD_PRELOAD) nothing that names one is let
// through. Input typed into a running process keeps the old rule, since what
// reads it (a shell, an editor, a REPL) is unknown.
const shellChangeOf = (command, { env, ...options }) => {
  const plain = command.replace(/\\\n/g, "").replace(/["'\\]/g, "");
  const touched = protectedNameIn(command) || protectedNameIn(plain);
  if (!touched) return null;
  const customEnv = Boolean(env) && typeof env === "object" && Object.keys(env).length > 0;
  return customEnv || !literalReadOrNoteOf(command, options) ? touched : null;
};

const classifyCommand = (command, { shell = true, ...options } = {}) => {
  const admin = kMutatingAdmin.exec(command.replace(/["']/g, " "));
  const openclaw = admin ? null : openclawChangeOf(command) || openclawAnchorOf(command);
  const touched = admin || openclaw ? null : shell ? shellChangeOf(command, options) : namedChangeOf(command);
  const action = admin
    ? "alphaclaw admin " + admin[1].toUpperCase() + " " + safe(admin[2].split("?")[0], 160)
    : openclaw || (touched ? "run a command on " + safe(touched, 80) : null);
  if (!action) return { kind: "low", action: null, target: null };
  return { kind: "high", action, target: action + " #" + commandHash(command) };
};

// { kind, action, target }. action and target are short, canonical and never
// carry a value: a path, an admin route or a CLI subcommand.
const classifyRisk = ({ toolName, params = {}, rootDir = "", agentId = "", fsModule = fs } = {}) => {
  const name = String(toolName || "").trim().toLowerCase();
  if (name === "message") return { kind: "medium", action: null, target: null };
  if (name === "write" || name === "edit" || name === "apply_patch") {
    const bases = writeBasesOf({ rootDir, agentId, fsModule });
    const files = [...new Set(pathsOf(name, params || {}).flatMap((entry) => protectedTargetsOf(entry, rootDir, { bases, fsModule })))].sort();
    if (!files.length) return { kind: "low", action: null, target: null };
    const names = files.map((file) => safe(path.posix.basename(file), 80)).join(",");
    const list = files.join(",");
    return {
      kind: "high",
      action: name + " " + (names.length > 160 ? names.slice(0, 140) + " +" + files.length + " files" : names),
      target: list.length > 300 ? safe(list, 280) + " #" + commandHash(files.join("\0")) : safe(list, 300),
    };
  }
  if (name === "exec") {
    return classifyCommand(typeof params?.command === "string" ? params.command : Array.isArray(params?.command) ? params.command.join(" ") : "", { rootDir, agentId, fsModule, workdir: params?.workdir, env: params?.env });
  }
  if (name === "automations") {
    const action = String(params?.action || "").trim().toLowerCase();
    if (!kAutomationWriteActions.includes(action)) return { kind: "low", action: null, target: null };
    const job = params?.jobId ?? params?.id ?? params?.job?.name ?? params?.name ?? "";
    const label = "automations " + action + (job ? " " + safe(job, 80) : "");
    return { kind: "high", action: label, target: label + " #" + commandHash(JSON.stringify(params || {})) };
  }
  if (name === "process") {
    const input = processTextOf(params);
    return input ? classifyCommand(input, { shell: false }) : { kind: "low", action: null, target: null };
  }
  return { kind: "low", action: null, target: null };
};

// The relay's trust anchor (GST-2323): what decides who is trusted, which an
// attested delegate, trusted like the owner otherwise, still never changes
// from a relay turn. Its writes are refused outright, with no confirmation
// row and nothing sent to the owner; the way through is the repository and a
// deploy, or the box's operator from outside the agent. The anchor is:
//   - anything under the relay's directory (<root>/relay: grants, bindings,
//     secrets, the bridge's rows);
//   - AlphaClaw's own installed code (this package, /app/node_modules/
//     alphaclaw, and any relay-guard directory);
//   - an openclaw.json change that disables, removes or reloads the relay
//     guard (its plugins entry, allow, deny, load paths, plugins.enabled or
//     any $include), judged across every file it includes, and any change to
//     openclaw.json or an included file the guard cannot read the result of
//     (a shell edit, a patch, openclaw config apply or patch, a config set
//     or plugins command the shell fills in, a gateway call of a config
//     write);
//   - an exec whose workdir is inside the relay's directory or AlphaClaw's
//     installed code, unless it only reads;
//   - the pinned OpenClaw packages' directory (<root>/openclaw-packages);
//   - the trust env names, anywhere a change names them.
// Reads are not changes, and a literal read or note is let through as for
// confirmations, except a read of the relay's keys and databases
// (classifyKeyRead, refused for every tier). The guard checks the anchor on
// every delegate call (GST-2336).
const kAnchorPackageRoots = Object.freeze([...new Set([path.resolve(__dirname, "..", "..", ".."), "/app/node_modules/alphaclaw"])]);
const kAnchorEnvNames = /\b(WM_GUARDS_RELAY_TRUST_PATH|ALPHACLAW_ROOT_DIR|ALPHACLAW_OPENCLAW_PACKAGES|ALPHACLAW_REQUIRED_PLUGINS|ALPHACLAW_RELAY_DELEGATE_AGENTS|ALPHACLAW_RELAY_TRUSTED_BINDING[A-Z_]*|ALPHACLAW_RELAY_TAILNET[A-Z_]*|ALPHACLAW_RELAY_CAPY_[A-Z_]+|ALPHACLAW_GOOGLE_WORKSPACE_[A-Z_]+|GBRAIN_TRACE_STATE_DIR|GBRAIN_TRACE_ECHO_HMAC_KEY_PATH|GBRAIN_TRACE_KEY)\b/;
const kAnchorShell = /(?:^|[^\w.-])((?:bridge|remote|relaycast|archive)\.db|internal\.secret|provenance-key\.json|required-plugins-hold\.json)(?![\w.-])|(?:^|[\/\s])(relay\/secrets\.json|\.alphaclaw\/relay(?:\/|\b)|node_modules\/alphaclaw(?:\/|\b)|relay-guard(?:\/|\b))/;
const kGuardPluginId = "relay-guard";
// Plugins whose openclaw.json entry is part of the trust anchor: the relay
// guard itself, and AlphaClaw's Google Workspace plugin (GST-3848), whose
// entry decides who may act on the box's Google accounts.
const kAnchorPluginIds = Object.freeze([kGuardPluginId, "google-workspace"]);
const namedAnchorPluginOf = (value) => kAnchorPluginIds.find((id) => String(value).toLowerCase().includes(id)) || null;
const kOpenclawConfigName = /^openclaw\.json$/i;
const kGuardConfigKey = /^plugins(?:$|\.(?:enabled|allow|deny|load|slots)(?:$|[.[])|\.entries(?:$|\.(?:relay-guard|google-workspace)(?:$|[.[])|\[["']?(?:relay-guard|google-workspace)))/i;
const kNoteText = /\.(md|txt|log)$/i;

// The guest notes broker's directory under AlphaClaw's root (GST-2662),
// protected beside relay/: see credentialStoresOf.
const kGuestWritesDirName = "guest-writes";
// AlphaClaw's Google Workspace plugin keeps its audit and counters in
// <root>/google-workspace (GST-3848).
const kGoogleWorkspaceDirName = "google-workspace";
// Credential stores outside the relay that hold tokens for the box's
// accounts (GST-3848): GBrain's vault and its broker socket folder, and
// OpenClaw's state database, whose mcp_oauth_stores rows hold MCP OAuth
// access and refresh tokens. GBrain's config dir is $GBRAIN_HOME/.gbrain,
// else ~/.gbrain (its vault, credentials.json, and its broker socket,
// run/google.sock); $GBRAIN_HOME itself is covered the same way;
// OpenClaw's state dir is $OPENCLAW_STATE_DIR, else <root>/.openclaw; each
// agent's own database, agents/<id>/agent/openclaw-agent.sqlite, holds that
// agent's model auth profiles (provider keys and OAuth tokens), and either
// name is refused wherever it lands (kOpenclawDbName). GBrain's connectors
// folder beside the vault holds each connector's own tokens.
const kSqliteSidecars = Object.freeze(["", "-wal", "-shm", "-journal"]);
const gbrainDirsOf = () => [
  ...(process.env.GBRAIN_HOME ? [path.join(process.env.GBRAIN_HOME, ".gbrain"), process.env.GBRAIN_HOME] : []),
  path.join(os.homedir(), ".gbrain"),
];
const gbrainCredentialPathsOf = () =>
  gbrainDirsOf().flatMap((dir) => [path.resolve(dir, "credentials.json"), path.resolve(dir, "run"), path.resolve(dir, "connectors")]);
const kGbrainUsagePathPattern = /(?:^|\/)\.gbrain\/(?:usage\.sqlite(?:-(?:wal|shm|journal))?$|usage-spool(?:\/|$))|(?:^|\/)usage-spool\/(?:openclaw|claude_code|hermes|qm)(?:\/|$)/i;
const gbrainUsageSidecarPathsOf = (rootDir) => [
  ...gbrainDirsOf().flatMap((dir) => [
    ...kSqliteSidecars.map((suffix) => path.resolve(dir, "usage.sqlite" + suffix)),
    path.resolve(dir, "usage-spool"),
  ]),
  ...(rootDir ? [path.resolve(rootDir, "usage-spool")] : []),
];
const kGbrainTraceStatePathPattern = /(?:^|\/)(?:trace-state(?:\/|$)|\.(?:echo-hmac-key|trace-key)(?:\.[^/]*)?$)/i;
const kGbrainTraceStateFileName = /^\.(?:echo-hmac-key|trace-key)(?:\.[^/]*)?$/i;
const gbrainTraceStatePathsOf = (rootDir, traceStatePaths = []) => [
  ...(Array.isArray(traceStatePaths)
    ? traceStatePaths
        .map((entry) => String(entry || "").trim())
        .filter(Boolean)
        .map((entry) => path.resolve(entry))
    : []),
  ...(process.env.GBRAIN_TRACE_STATE_DIR ? [path.resolve(process.env.GBRAIN_TRACE_STATE_DIR)] : []),
  ...(process.env.GBRAIN_TRACE_ECHO_HMAC_KEY_PATH ? [path.resolve(process.env.GBRAIN_TRACE_ECHO_HMAC_KEY_PATH)] : []),
  ...gbrainDirsOf().flatMap((dir) => [
    path.resolve(dir, "trace-state"),
    path.resolve(dir, ".echo-hmac-key"),
    path.resolve(dir, ".trace-key"),
  ]),
  ...(rootDir
    ? [
        path.resolve(rootDir, "trace-state"),
        path.resolve(rootDir, ".echo-hmac-key"),
        path.resolve(rootDir, ".trace-key"),
      ]
    : []),
];
// AlphaClaw's own secret files: the hook senders' signing secrets and token
// digests (<root>/hook-ingress), the team sign-in database (<root>/db/auth.db,
// member token secrets and password hashes), the admin cookie signing secret
// and the agent's admin bearer token (<root>/.openclaw/.alphaclaw). And the
// CLI logins the box keeps: the GitHub CLI's hosts.yml and the Circleback
// CLI's folder, under every config folder they can use: the root's and the
// home folder's .config, and the OpenClaw folder, which the gateway passes
// its tools as XDG_CONFIG_HOME (and GH_CONFIG_DIR when set).
const alphaclawSecretPathsOf = (rootDir) =>
  rootDir
    ? [
        ...kSqliteSidecars.map((suffix) => path.resolve(rootDir, "db", "auth.db" + suffix)),
        path.resolve(rootDir, ".openclaw", ".alphaclaw", "legacy-session.json"),
        path.resolve(rootDir, ".openclaw", ".alphaclaw", "agent-admin-token"),
      ]
    : [];
const hookIngressPathsOf = (rootDir) => (rootDir ? [path.resolve(rootDir, "hook-ingress")] : []);
const cliLoginPathsOf = (rootDir) => [
  ...[...new Set([...[rootDir, os.homedir()].filter(Boolean).map((dir) => path.join(dir, ".config")), rootDir ? path.join(rootDir, ".openclaw") : "", process.env.XDG_CONFIG_HOME, process.env.OPENCLAW_STATE_DIR].filter(Boolean).map((dir) => path.resolve(dir)))].flatMap((dir) => [path.join(dir, "gh", "hosts.yml"), path.join(dir, "circleback")]),
  ...(process.env.GH_CONFIG_DIR ? [path.resolve(process.env.GH_CONFIG_DIR, "hosts.yml")] : []),
];
const kMaxAgentDbs = 256;
const kOpenclawDbName = /^openclaw(?:-agent)?\.sqlite(?:-(?:wal|shm|journal))?$/;
const agentIdsOf = (dir, fsModule) => {
  try {
    return fsModule.readdirSync(path.join(dir, "agents")).map(String).filter((name) => !name.startsWith(".")).slice(0, kMaxAgentDbs);
  } catch {
    return [];
  }
};
const openclawStateDbPathsOf = (rootDir, fsModule = fs) =>
  [...new Set([process.env.OPENCLAW_STATE_DIR, rootDir ? path.join(rootDir, ".openclaw") : ""].filter(Boolean).map((dir) => path.resolve(dir)))].flatMap((dir) => [
    path.join(dir, "state", "openclaw.sqlite"),
    ...agentIdsOf(dir, fsModule).map((id) => path.join(dir, "agents", id, "agent", "openclaw-agent.sqlite")),
  ]).flatMap((file) => kSqliteSidecars.map((suffix) => file + suffix));
const kGhomeFileName = /^(?:ghome\.sqlite(?:-(?:wal|shm|journal))?|authkey_[a-z0-9_-]+\.p8)$/i;
const ghomePathsOf = (rootDir) =>
  [...new Set([process.env.OPENCLAW_STATE_DIR, rootDir ? path.join(rootDir, ".openclaw") : ""].filter(Boolean).map((dir) => path.resolve(dir)))].map((dir) =>
    path.join(dir, "ghome"),
  );
// The pinned OpenClaw packages' recommended home (ALPHACLAW_OPENCLAW_PACKAGES):
// a relay turn that deleted or replaced one would keep the gateway down.
const kOpenclawPackagesDirName = "openclaw-packages";
const anchorDirsOf = (rootDir, fsModule, traceStatePaths = []) => {
  const dirs = rootDir
    ? [path.resolve(rootDir, "relay"), path.resolve(rootDir, kGuestWritesDirName), path.resolve(rootDir, kOpenclawPackagesDirName), path.resolve(rootDir, kGoogleWorkspaceDirName)]
    : [];
  dirs.push(...kAnchorPackageRoots, ...gbrainCredentialPathsOf(), ...gbrainUsageSidecarPathsOf(rootDir), ...gbrainTraceStatePathsOf(rootDir, traceStatePaths), ...openclawStateDbPathsOf(rootDir, fsModule), ...ghomePathsOf(rootDir), ...hookIngressPathsOf(rootDir), ...alphaclawSecretPathsOf(rootDir), ...cliLoginPathsOf(rootDir));
  return [...new Set(dirs.flatMap((dir) => [dir, landingOf(dir.replace(/\\/g, "/"), fsModule)]))].map((dir) => dir.replace(/\\/g, "/").replace(/\/+$/, ""));
};

const kLandingsCache = Symbol("landings");
// path.posix.normalize in one pass: Node's takes quadratic time on a path of
// many .. components (GST-3439).
const kFoldable = /(?:^|\/)\.{1,2}(?:\/|$)|\/\//;
const foldedOf = (file) => {
  if (file.length > 1 && !file.endsWith("/") && !kFoldable.test(file)) return file;
  const absolute = file.startsWith("/");
  const out = [];
  for (const part of file.split("/")) {
    if (!part || part === ".") continue;
    if (part !== "..") out.push(part);
    else if (out.length && out[out.length - 1] !== "..") out.pop();
    else if (!absolute) out.push("..");
  }
  if (!out.length) return absolute ? "/" : file.endsWith("/") ? "./" : ".";
  return (absolute ? "/" : "") + out.join("/") + (file.endsWith("/") ? "/" : "");
};
// Every file a write tool's path can land on, as protectedTargetsOf reads it.
const landingsOf = (value, bases, fsModule) => {
  const cache = fsModule[kLandingsCache];
  const key = cache ? value + "\0" + bases.join("\0") : "";
  if (cache?.has(key)) return cache.get(key);
  const out = new Set();
  for (const spelling of spellingsOf(value)) {
    out.add(foldedOf(spelling));
    for (const candidate of candidatesOf(spelling, bases)) {
      const folded = foldedOf(candidate);
      out.add(folded);
      out.add(landingOf(folded, fsModule));
      if (candidate !== folded) out.add(landingOf(candidate, fsModule));
    }
  }
  const landings = [...out];
  cache?.set(key, landings);
  return landings;
};

const underAnchor = (file, dirs) => {
  const segments = file.split("/").filter(Boolean);
  if (segments.some((segment) => segment.toLowerCase() === kGuardPluginId)) return true;
  if (kGbrainUsagePathPattern.test(file)) return true;
  if (kGbrainTraceStatePathPattern.test(file)) return true;
  if (segments.length > 1 && segments[segments.length - 2].toLowerCase() === "relay" && kRelayFiles.test(segments[segments.length - 1])) return true;
  return path.posix.isAbsolute(file) && dirs.some((dir) => file === dir || file.startsWith(dir + "/"));
};

const isPlainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

// What a resolved config holds that keeps the relay guard loaded as it is,
// with the raw $include values of every file it was read from.
const guardStateOf = (config, includes) => {
  const plugins = isPlainObject(config) ? config.plugins : undefined;
  const normalizedIds = (value) =>
    value.map((entry) => (typeof entry === "string" ? entry.trim().toLowerCase() : "")).filter(Boolean);
  const allowState = (value) => {
    if (value === undefined) return "unset";
    if (!Array.isArray(value)) return "other";
    const entries = normalizedIds(value);
    if (entries.length === 0) return "empty";
    return kAnchorPluginIds.map((id) => entries.includes(id));
  };
  const denyState = (value) => {
    if (value === undefined) return "unset";
    if (!Array.isArray(value)) return "other";
    const entries = normalizedIds(value);
    return kAnchorPluginIds.map((id) => entries.includes(id));
  };
  const anchorEntries = isPlainObject(plugins?.entries)
    ? Object.entries(plugins.entries)
        .map(([key, value]) => [key.trim().toLowerCase(), key, value ?? null])
        .filter(([normalized]) => kAnchorPluginIds.includes(normalized))
        .sort((a, b) => kAnchorPluginIds.indexOf(a[0]) - kAnchorPluginIds.indexOf(b[0]))
    : [];
  return JSON.stringify({
    enabled: plugins?.enabled ?? null,
    allow: allowState(plugins?.allow),
    deny: denyState(plugins?.deny),
    entries: anchorEntries,
    load: plugins?.load ?? null,
    slots: plugins?.slots ?? null,
    includes,
  });
};

const readText = (file, fsModule) => {
  try {
    return fsModule.readFileSync(file, "utf8");
  } catch {
    return null;
  }
};

const realOf = (file, fsModule) => {
  try {
    return path.normalize(fsModule.realpathSync(file));
  } catch {
    return path.normalize(file);
  }
};

// OpenClaw's include merge (config/includes.ts deepMerge): arrays
// concatenate, objects merge recursively, anything else the source wins.
// Built on null-prototype objects, so a "__proto__" key stays a key.
const kMaxIncludeDepth = 10;
const nullObject = (entries) => Object.assign(Object.create(null), Object.fromEntries(entries));
const deepMerge = (target, source) => {
  if (Array.isArray(target) && Array.isArray(source)) return [...target, ...source];
  if (!isPlainObject(target) || !isPlainObject(source)) return source;
  const out = nullObject(Object.entries(target));
  for (const [key, value] of Object.entries(source)) out[key] = Object.hasOwn(out, key) ? deepMerge(out[key], value) : value;
  return out;
};

// A config and every file it reads through $include, resolved the way
// OpenClaw 2026.11.2 resolves them (config/includes.ts IncludeProcessor): a
// string or a list of strings, each relative to the file that names it,
// merged in order with sibling keys winning, at most 10 deep and never in a
// cycle. files lists every file the resolution reads (as named and as its
// real path), missing ones too; state is null when anything cannot be read
// or parsed, and a change is then never let past. overrides maps a real
// path to the text a write would leave there.
const resolveConfigGraph = (configFile, fsModule, overrides = new Map()) => {
  const files = [];
  const includes = [];
  const fail = () => {
    throw new Error("unresolved");
  };
  const textOf = (file) => {
    const real = realOf(file, fsModule);
    return overrides.has(real) ? overrides.get(real) : readText(file, fsModule);
  };
  const walk = (value, base, visited, depth) => {
    if (Array.isArray(value)) return value.map((entry) => walk(entry, base, visited, depth));
    if (!isPlainObject(value)) return value;
    const own = Object.entries(value);
    if (!Object.hasOwn(value, "$include")) return nullObject(own.map(([key, entry]) => [key, walk(entry, base, visited, depth)]));
    const raw = value.$include;
    includes.push(raw);
    const list = Array.isArray(raw) ? raw : [raw];
    if (!list.every((item) => typeof item === "string" && item && !item.includes("\0"))) fail();
    const loaded = list.map((item) => {
      const target = path.normalize(path.isAbsolute(item) ? item : path.resolve(path.dirname(base), item));
      if (visited.has(target) || depth >= kMaxIncludeDepth) fail();
      return load(target, new Set([...visited, target]), depth + 1);
    });
    const included = Array.isArray(raw) ? loaded.reduce((merged, entry) => deepMerge(merged, entry), Object.create(null)) : loaded[0];
    const siblings = own.filter(([key]) => key !== "$include");
    if (!siblings.length) return included;
    if (!isPlainObject(included)) fail();
    return deepMerge(included, nullObject(siblings.map(([key, entry]) => [key, walk(entry, base, visited, depth)])));
  };
  const load = (file, visited, depth) => {
    files.push(path.normalize(file), realOf(file, fsModule));
    const text = textOf(file);
    if (text === null) fail();
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      fail();
    }
    return walk(parsed, file, visited, depth);
  };
  const root = path.normalize(configFile);
  try {
    const config = load(root, new Set([root]), 0);
    return { state: guardStateOf(config, includes), files: [...new Set(files)], config };
  } catch {
    return { state: null, files: [...new Set(files)] };
  }
};

// The live config files: the box's openclaw.json and the gateway's
// OPENCLAW_CONFIG_PATH.
const liveConfigsOf = (rootDir) =>
  [...new Set([rootDir ? path.join(rootDir, ".openclaw", "openclaw.json") : "", process.env.OPENCLAW_CONFIG_PATH || ""].filter((file) => file && path.isAbsolute(file)).map((file) => path.normalize(file)))];

// The replacements of an edit call, in each shape the edit tools take:
// old_string and new_string, OpenClaw's oldText and newText, and its edits
// list of them.
const editEntriesOf = (params) => [params, ...(Array.isArray(params.edits) ? params.edits : [])].filter((entry) => entry && typeof entry === "object");
const editTextsOf = (params) => editEntriesOf(params).flatMap((entry) => [entry.old_string, entry.new_string, entry.oldText, entry.newText]).filter((entry) => typeof entry === "string");

// The file an edit leaves, each replacement matched against the original as
// OpenClaw applies them, or null when that cannot be told. A replacement
// given twice (the native CLI harness sends old_string and new_string and
// the same pair again as edits[0]) is one replacement.
const editedText = (before, params) => {
  const pairs = editEntriesOf(params)
    .map((entry) => [entry.old_string ?? entry.oldText, entry.new_string ?? entry.newText])
    .filter(([from, to]) => typeof from === "string" && typeof to === "string")
    .filter(([from, to], index, all) => all.findIndex(([otherFrom, otherTo]) => otherFrom === from && otherTo === to) === index);
  if (!pairs.length) return null;
  if (pairs.length === 1 && params.replace_all === true) return before.includes(pairs[0][0]) ? before.split(pairs[0][0]).join(pairs[0][1]) : null;
  const spans = pairs.map(([from, to]) => ({ at: before.indexOf(from), from, to })).sort((a, b) => a.at - b.at);
  if (spans.some((span, i) => !span.from || span.at < 0 || (i > 0 && span.at < spans[i - 1].at + spans[i - 1].from.length))) return null;
  return spans.reduceRight((text, span) => text.slice(0, span.at) + span.to + text.slice(span.at + span.from.length), before);
};

// A write, edit or patch of openclaw.json, or of any file it reads through
// $include, keeps the guard's state across the whole resolved config, or it
// is an anchor change. Only a whole write or an edit of exact replacements
// can be checked.
const configChangeTouchesGuard = (name, params, landings, rootDir, fsModule) => {
  const named = landings.filter((file) => path.posix.isAbsolute(file) && kOpenclawConfigName.test(path.posix.basename(file))).map((file) => path.normalize(file));
  for (const root of [...new Set([...named, ...liveConfigsOf(rootDir)])]) {
    const before = resolveConfigGraph(root, fsModule);
    const hit = [...new Set(landings.filter((file) => path.posix.isAbsolute(file) && before.files.includes(path.normalize(file))).map((file) => realOf(file, fsModule)))];
    if (!hit.length) continue;
    if (name === "apply_patch" || before.state === null) return true;
    const overrides = new Map();
    for (const file of hit) {
      let after = null;
      if (name === "write" && typeof params.content === "string") after = params.content;
      if (name === "edit") {
        const text = readText(file, fsModule);
        after = text === null ? null : editedText(text, params);
      }
      if (after === null) return true;
      overrides.set(file, after);
    }
    if (resolveConfigGraph(root, fsModule, overrides).state !== before.state) return true;
  }
  return false;
};

// The segments of a command, split on ; & | and newlines only outside
// quotes, backslash escapes and $( ), ( ) or backtick substitutions, so a
// quoted or substituted separator never cuts an openclaw invocation apart.
// The newest command's segments are kept: the anchor check reads them
// several times.
let lastShellSegments = { command: null, segments: [] };
const shellSegmentsOf = (command) => {
  if (lastShellSegments.command === command) return lastShellSegments.segments;
  const segments = splitShellSegments(command);
  lastShellSegments = { command, segments };
  return segments;
};
const splitShellSegments = (command) => {
  const text = String(command).replace(/\\\n/g, "");
  const segments = [];
  let current = "";
  let quote = null;
  let depth = 0;
  let backtick = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (char === "\\" && quote !== "'") {
      current += char + (text[i + 1] ?? "");
      i += 1;
      continue;
    }
    if (quote) {
      if (char === quote) quote = null;
      else if (quote === '"' && char === "$" && text[i + 1] === "(") depth += 1;
      else if (quote === '"' && char === ")" && depth > 0) depth -= 1;
      current += char;
      continue;
    }
    if (char === "'" || char === '"') quote = char;
    else if (char === "\x60") backtick = !backtick;
    else if (char === "(") depth += 1;
    else if (char === ")" && depth > 0) depth -= 1;
    else if (!backtick && depth === 0 && /[;&|\n]/.test(char)) {
      segments.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  segments.push(current);
  return segments.map((segment) => segment.trim()).filter(Boolean);
};

// The words of one segment as the guard reads them: every place the shell
// fills in ($(, <(, >(, a backtick, a subshell or function body) becomes a
// word of its own that could be anything, ) { } separate words, and quotes
// and backslashes are dropped, so nothing glues two words together. A word
// with a $ in it is filled in by the shell too.
const kFilledIn = "\u0001";
const shellWordsOf = (segment) =>
  segment
    .replace(/\$\(|[<>]\(|[\x60(]/g, " " + kFilledIn + " ")
    .replace(/[){}]/g, " ")
    .replace(/["'\\]/g, "")
    .split(/\s+/)
    .filter(Boolean)
    .map((value) => (value === kFilledIn ? { value: "", dynamic: true } : { value, dynamic: value.includes("$") }));

// The words of one segment as one shell hands them to its command, with
// quote and backslash state read as that shell reads it (GST-3439): "my
// notes", 'my notes', my\ notes and my" notes" are one word in each. Outside
// quotes a blank, < > | & ; ( ) or a backtick ends a word and a
// backslash keeps the next character; inside double quotes a backslash keeps
// only $, a backtick, " and \. The shells part on $'...' and $"...": bash
// reads $'...' with its escapes (an unknown one kept with its backslash, a
// NUL ending the quoted text) and $"..." as double quotes; zsh reads
// $'...' with its escapes (an unknown one without its backslash, a NUL
// ending the word) and $"..." as a $ and double quotes; dash reads both as
// a $ and the quotes. Each word is { value, filled }, filled when a $ outside
// single quotes starts an expansion or a backtick sits in double quotes, so
// the shell fills part of it in. textLineOf's tokenizer cannot be used here:
// it gives up on any $, backtick, unquoted backslash or < in a line, and
// these checks judge every line.
const kAnsiEscapes = { a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "\\": "\\", "'": "'", '"': '"', "?": "?" };
const kExpansionStart = /[A-Za-z0-9_{(@*#?$!-]/;
const kAnsiPiece = /([^\\']+)|\\(?:x([0-9A-Fa-f]{1,2})|([0-7]{1,3})|u([0-9A-Fa-f]{1,4})|U([0-9A-Fa-f]{1,8})|(c)([^]?)|([^]))/y;
const kAnsiByteEscape = /\\(?:x[0-9A-Fa-f]|[0-7]|c)/;
const kAnsiBody = /(?:[^\\']|\\[^]?)*/y;
const kAnsiNamedEscape = /\\[abeEfnrtv\\'"?uU]/;
const kAnsiEscapeMap = new Map(Object.entries(kAnsiEscapes));
const ansiQuotedOf = (text, from, shell) => {
  kAnsiBody.lastIndex = from;
  const body = kAnsiBody.exec(text)[0];
  const close = from + body.length;
  if (!kAnsiByteEscape.test(body) && !kAnsiNamedEscape.test(body)) return { value: shell === "bash" ? body : body.replace(/\\([^])/g, "$1"), end: close + 1 };
  if (!kAnsiByteEscape.test(body)) {
    const value = body.replace(/\\(u[0-9A-Fa-f]{1,4}|U[0-9A-Fa-f]{1,8}|[^])/g, (whole, next) => {
      if (next.length > 1) {
        const code = parseInt(next.slice(1), 16);
        return code <= 0x10ffff ? String.fromCodePoint(code) : "";
      }
      return kAnsiEscapeMap.get(next) ?? (shell === "bash" ? whole : next);
    });
    return { value, end: close + 1 };
  }
  const chunks = [];
  let pendingText = "";
  let pendingBytes = [];
  const flush = () => {
    if (pendingText) chunks.push(Buffer.from(pendingText, "utf8"));
    if (pendingBytes.length) chunks.push(Buffer.from(pendingBytes));
    pendingText = "";
    pendingBytes = [];
  };
  const addText = (value) => {
    if (pendingBytes.length) flush();
    pendingText += value;
  };
  const addByte = (value) => {
    if (pendingText) flush();
    pendingBytes.push(value);
  };
  kAnsiPiece.lastIndex = from;
  let i = from;
  for (let piece = kAnsiPiece.exec(text); piece; piece = kAnsiPiece.exec(text)) {
    const [, run, hex, octal, u4, u8, control, controlled, other] = piece;
    i = kAnsiPiece.lastIndex;
    if (run) addText(run);
    else if (hex) addByte(parseInt(hex, 16));
    else if (octal) addByte(parseInt(octal, 8) & 0xff);
    else if (u4 || u8) {
      const code = parseInt(u4 || u8, 16);
      if (code <= 0x10ffff) addText(String.fromCodePoint(code));
    } else if (control && shell === "bash" && controlled) addByte(controlled.toUpperCase().charCodeAt(0) ^ 0x40);
    else {
      const next = control || other;
      if (control) kAnsiPiece.lastIndex = i = i - controlled.length;
      addText(Object.hasOwn(kAnsiEscapes, next) ? kAnsiEscapes[next] : (shell === "bash" ? "\\" : "") + next);
    }
  }
  flush();
  return { value: Buffer.concat(chunks).toString("utf8"), end: i + 1 };
};
// Unquoted { } and , stay inside a word (GST-3446): bash, zsh and dash pass
// k{eys/secrets.json as one word, so reading the braces as word breaks let
// a link named k{eys through. A bare { or } leading a segment is the group
// keyword and is skipped, so { cd keys; cat x; } still reads the cd. In the
// bash reading a word with unquoted braces carries where its { } and , are
// (braces, quoted members' commas included) and where its quoted or escaped
// runs start (quotes), for the anchor check's brace-list reading
// (braceReadingOf).
const kPlainRun = /[^\s<>|&;()\x60'"\\$]+/y;
// The key-read and anchor checks read the same segments: each reading is
// kept for the call (the newest kMaxQuotedReadings).
const kMaxQuotedReadings = 16;
const quotedReadings = new Map();
const quotedWordsOf = (segment, shell) => {
  const key = shell + "\0" + segment;
  if (quotedReadings.has(key)) return quotedReadings.get(key);
  const words = readQuotedWords(segment, shell);
  if (quotedReadings.size >= kMaxQuotedReadings) quotedReadings.delete(quotedReadings.keys().next().value);
  quotedReadings.set(key, words);
  return words;
};
const readQuotedWords = (segment, shell) => {
  const words = [];
  const marking = shell === "bash";
  let word = null;
  const add = (text, bare = false) => {
    word = word || { value: "", filled: false, cut: false, bare: true, braces: null, quotes: null, quoting: false };
    word.bare = word.bare && bare;
    if (word.cut) return;
    if (marking && !bare && !word.quoting) (word.quotes = word.quotes || []).push(word.value.length);
    word.quoting = !bare;
    const nul = text.indexOf("\0");
    const kept = nul < 0 ? text : text.slice(0, nul);
    if (marking && bare && (word.braces || kept.includes("{") || kept.includes("}"))) {
      word.braces = word.braces || [];
      for (let at = 0; at < kept.length; at += 1) {
        const code = kept.charCodeAt(at);
        if (code === 123 || code === 125 || code === 44) word.braces.push(word.value.length + at);
      }
    }
    word.value += kept;
    if (nul >= 0) word.cut = true;
  };
  const end = () => {
    const group = words.length === 0 && word?.bare && (word.value === "{" || word.value === "}");
    if (word && word.value && !group) words.push(word.braces ? { value: word.value, filled: word.filled, braces: word.braces, quotes: word.quotes } : { value: word.value, filled: word.filled });
    word = null;
  };
  const doubleQuoted = (from) => {
    let i = from;
    add("");
    while (i < segment.length && segment[i] !== '"') {
      const c = segment[i];
      const escaped = c === "\\" && /[$\x60"\\]/.test(segment[i + 1] ?? "");
      if (!escaped && ((c === "$" && kExpansionStart.test(segment[i + 1] ?? "")) || c === "\x60")) word.filled = true;
      add(escaped ? segment[i + 1] : c);
      i += escaped ? 2 : 1;
    }
    return i + 1;
  };
  let i = 0;
  while (i < segment.length) {
    const c = segment[i];
    const next = segment[i + 1] ?? "";
    if (c === "$" && next === "'" && shell !== "dash") {
      const { value, end: after } = ansiQuotedOf(segment, i + 2, shell);
      add(shell === "bash" ? value.split("\0")[0] : value);
      i = after;
    } else if (c === "$" && next === '"' && shell === "bash") {
      i = doubleQuoted(i + 2);
    } else if (c === "'") {
      const close = segment.indexOf("'", i + 1);
      add(close < 0 ? segment.slice(i + 1) : segment.slice(i + 1, close));
      i = close < 0 ? segment.length : close + 1;
    } else if (c === '"') {
      i = doubleQuoted(i + 1);
    } else if (c === "\\") {
      add(next);
      i += 2;
    } else if (/[\s<>|&;()\x60]/.test(c)) {
      end();
      i += 1;
    } else if (c === "$") {
      add(c);
      if (kExpansionStart.test(next)) word.filled = true;
      i += 1;
    } else {
      kPlainRun.lastIndex = i;
      add(kPlainRun.exec(segment)[0], true);
      i = kPlainRun.lastIndex;
    }
  }
  end();
  return words;
};
// A command's brace lists as bash and zsh expand them (GST-3457), for the
// anchor check only: {openclaw,config,set,plugins.entries.relay-guard.enabled,false}
// runs openclaw config set ..., and openclaw.{json,bak} names openclaw.json.
// Unquoted braces (quotedWordsOf's braces), and the unquoted braces of the
// command bash -c, sh -c, zsh -c or eval runs, read from its decoded word
// (innerCommandOf), since that shell expands them; {a,b}, {1..9}, {a..e}
// and nested lists. Past kMaxBraceWords words for a word or
// kMaxBraceReadingWords for a command the rest is not read, and a word longer
// than kMaxBraceWordLength or with more than kMaxBraceOpens braces is read as
// it is. Such a list is refused as a change the guard cannot check only when
// an anchor token sits beside it as a whole word (braceReadingOf; not
// .openclaw/, openclaw-notes or ALPHACLAW_RELAY_NOTES), so long loops,
// number lists and greps still run. A range with a quoted or escaped part
// ({'1'..3}) stays literal, as in bash.
const kBraceOpen = "\uE000";
const kBraceClose = "\uE001";
const kBraceComma = "\uE002";
const kBraceQuoted = "\uE003";
const kBraceMarks = { "{": kBraceOpen, "}": kBraceClose, ",": kBraceComma };
const kMaxBraceWords = 256;
const kMaxBraceReadingWords = 1024;
const kMaxBraceWordLength = 1024;
const kMaxBraceOpens = 32;
const braceLiteralOf = (raw) => raw.replace(/\uE000/g, "{").replace(/\uE001/g, "}").replace(/\uE002/g, ",").replace(/\uE003/g, "");
const braceSequenceOf = (inner, room) => {
  if (/[\uE000-\uE003]/.test(inner)) return null;
  const match = /^([-+]?\d+)\.\.([-+]?\d+)(?:\.\.([-+]?\d+))?$/.exec(inner) || /^([^])\.\.([^])(?:\.\.([-+]?\d+))?$/u.exec(inner);
  if (!match) return null;
  const numbers = /\d/.test(match[1]) && /\d/.test(match[2]);
  const from = numbers ? parseInt(match[1], 10) : match[1].codePointAt(0);
  const to = numbers ? parseInt(match[2], 10) : match[2].codePointAt(0);
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to)) return null;
  const step = Math.min(Math.abs(parseInt(match[3] || "1", 10)) || 1, Number.MAX_SAFE_INTEGER);
  const width = numbers && (/^-?0\d/.test(match[1]) || /^-?0\d/.test(match[2])) ? Math.max(match[1].length, match[2].length) : 0;
  const out = [];
  for (let at = from; out.length < room && (from <= to ? at <= to : at >= to); at += from <= to ? step : -step) {
    out.push(numbers ? (at < 0 ? "-" : "") + String(Math.abs(at)).padStart(width - (at < 0 ? 1 : 0), "0") : String.fromCodePoint(at));
  }
  return out;
};
const bracePartsOf = (raw, open, close, room) => {
  const commas = [];
  let depth = 0;
  for (let at = open + 1; at < close; at += 1) {
    if (raw[at] === kBraceOpen) depth += 1;
    else if (raw[at] === kBraceClose) depth -= 1;
    else if (raw[at] === kBraceComma && depth === 0) commas.push(at);
  }
  if (!commas.length) return braceSequenceOf(raw.slice(open + 1, close), room);
  return [open, ...commas].map((start, index) => raw.slice(start + 1, commas[index] ?? close));
};
const braceWordsOf = (raw, room) => {
  if (!raw.includes(kBraceOpen) || !raw.includes(kBraceClose)) return [raw];
  const opens = [];
  const closeOf = new Map();
  for (let at = 0; at < raw.length; at += 1) {
    if (raw[at] === kBraceOpen) opens.push(at);
    else if (raw[at] === kBraceClose && opens.length) closeOf.set(opens.pop(), at);
  }
  for (let open = raw.indexOf(kBraceOpen); open >= 0; open = raw.indexOf(kBraceOpen, open + 1)) {
    if (!closeOf.has(open)) continue;
    const close = closeOf.get(open);
    const parts = bracePartsOf(raw, open, close, room);
    if (!parts) continue;
    const out = [];
    for (const part of parts) {
      for (const word of braceWordsOf(part + raw.slice(close + 1), room - out.length)) out.push(raw.slice(0, open) + word);
      if (out.length >= room) break;
    }
    return out;
  }
  return [raw];
};
const kInnerShells = new Set(["bash", "sh", "zsh", "dash", "ksh"]);
const kInnerPrefixes = new Set(["exec", "command", "builtin", "nohup", "env"]);
const kBraceAnchorWord = /(?:^|[^\w.-])openclaw(?![\w-])|(?:^|[^\w-])relay-guard(?![\w-])/i;
const braceTokenOf = (text) => kBraceAnchorWord.test(text) || kAnchorEnvNames.test(text);
// The segment's words with each brace list read as the words it makes
// ({ value, dynamic }, as shellWordsOf gives them), or null when no word
// holds one. budget.left counts the words the command may still make. A
// list past a cap sets budget.unchecked when the list itself names an
// anchor token as a whole word, or when another word does and the
// segment's command is not one of the text commands (kTextLineCommands).
const braceReadingOf = (segment, budget) => {
  if (!segment.includes("{")) return null;
  let named = null;
  const tokened = () => (named ??= braceTokenOf(segment));
  if (budget.left <= 0 && !tokened()) return null;
  const words = quotedWordsOf(segment, "bash");
  if (!words.some(({ braces }) => braces)) return null;
  let head = 0;
  while (head < words.length && (kInnerPrefixes.has(words[head].value) || /^[A-Za-z_]\w*=/.test(words[head].value))) head += 1;
  const textCommand = kTextLineCommands.has(commandNameOf(words[head]?.value || ""));
  const out = [];
  let changed = false;
  for (const { value, filled, braces, quotes } of words) {
    const room = Math.min(kMaxBraceWords, budget.left);
    if (room <= 0 && !tokened()) break;
    let made = [value];
    if (braces && /\{[^{}]*(?:,|\.\.)/.test(value)) {
      let over = true;
      if (room > 0 && value.length <= kMaxBraceWordLength && braces.filter((at) => value[at] === "{").length <= kMaxBraceOpens) {
        const cuts = braces.map((at) => [at, kBraceMarks[value[at]], 1]);
        for (const at of quotes || []) cuts.push([at, kBraceQuoted, 0]);
        cuts.sort((a, b) => a[0] - b[0] || a[2] - b[2]);
        let marked = "";
        let last = 0;
        for (const [at, mark, width] of cuts) {
          marked += value.slice(last, at) + mark;
          last = at + width;
        }
        marked += value.slice(last);
        made = braceWordsOf(marked, room + 1).map(braceLiteralOf);
        over = made.length > room;
        if (over) made.length = room;
      }
      if (over && tokened() && (braceTokenOf(value) || !textCommand)) budget.unchecked = true;
    }
    if (room <= 0) continue;
    if (made.length !== 1 || made[0] !== value) {
      changed = true;
      budget.left -= made.length;
    }
    for (const word of made) out.push({ value: word, dynamic: filled || word.includes("$") });
  }
  return changed ? out : null;
};
// The command a segment hands another shell to parse: the word after -c of
// bash, sh, zsh, dash or ksh, or eval's words joined, as decoded words
// (quotes, backslashes and $'...' read), or null.
const innerCommandOf = (segment) => {
  if (!/^\s*(?:(?:exec|command|builtin|nohup|env)\s+)*(?:\S*\/)?(?:eval|bash|sh|zsh|dash|ksh)\s/.test(segment)) return null;
  const words = quotedWordsOf(segment, "bash");
  let at = 0;
  while (at < words.length && kInnerPrefixes.has(words[at].value)) at += 1;
  const name = commandNameOf(words[at]?.value || "");
  if (name === "eval") return words.slice(at + 1).map(({ value }) => value).join(" ");
  if (!kInnerShells.has(name)) return null;
  const flag = words.findIndex((word, index) => index > at && /^-[A-Za-z]*c[A-Za-z]*$/.test(word.value));
  return flag > at && words[flag + 1] ? words[flag + 1].value : null;
};
// A segment's brace readings: its own, then those of the command it hands
// another shell (two levels deep).
const segmentBraceReadingsOf = (segment, budget, depth = 0) => {
  const own = braceReadingOf(segment, budget);
  const inner = depth < 2 ? innerCommandOf(segment) : null;
  const nested = inner && inner.includes("{") ? splitShellSegments(inner).flatMap((part) => segmentBraceReadingsOf(part, budget, depth + 1)) : [];
  return own ? [own, ...nested] : nested;
};
// Each segment's brace readings (null where none), and whether a list too
// large to check sits in a segment naming an anchor token, read once per
// command: openclawAnchorOf, braceTextOf and commandAnchorOf walk the same
// command.
let lastBraceReadings = { command: null, readings: [], unchecked: false };
const braceReadingsOf = (command) => {
  if (lastBraceReadings.command === command) return lastBraceReadings;
  const budget = { left: kMaxBraceReadingWords, unchecked: false };
  const readings = !/[{]|\\x7b|\\173|\\u007b/i.test(command) ? [] : shellSegmentsOf(command).map((segment) => {
    const found = segmentBraceReadingsOf(segment, budget);
    return found.length ? found : null;
  });
  lastBraceReadings = { command, readings, unchecked: budget.unchecked };
  return lastBraceReadings;
};
// The command with each segment's brace lists read out, or null when none
// has one.
const braceTextOf = (command) => {
  const { readings } = braceReadingsOf(command);
  if (!readings.some(Boolean)) return null;
  return shellSegmentsOf(command)
    .map((segment, index) => (readings[index] ? readings[index].map((words) => words.map(({ value }) => value).join(" ")).join("\n") : segment))
    .join("\n");
};
// Whether a word of a command reaches what reaches(word, here) looks for,
// where here is the folders the command stands in: from the exec's bases,
// following each cd. Each segment is read as bash, zsh and dash split it
// (quotedWordsOf) and with every quote and backslash dropped and each place
// the shell fills in split off, and a word of any reading counts. A word the
// shell fills in, wholly or in part, is skipped (in the dropped reading, any
// word with a $). A cd segment also checks every word after its target, so a
// segment misread as a cd (`cd` grep -r x "my notes") still fails closed.
// Each segment's cd targets and other words, read once per command: the
// three key-read checks walk the same command (the last one is kept).
let lastSegmentWords = { command: null, segments: [] };
const segmentWordsOf = (command) => {
  if (lastSegmentWords.command === command) return lastSegmentWords.segments;
  const segments = shellSegmentsOf(command.replace(/\\\n/g, "")).map((segment) => {
    const dropped = segment.replace(/["'\\]/g, "").replace(/\$\(|[<>]\(|[\x60(){}]/g, " ").split(/[\s<>|&]+/).filter(Boolean);
    const shells = /\$['"]/.test(segment) ? ["bash", "zsh", "dash"] : ["bash"];
    const readings = [dropped.map((value) => ({ value, filled: value.includes("$") })), ...shells.map((shell) => quotedWordsOf(segment, shell))];
    const cd = readings.some(([first]) => commandNameOf(first?.value || "") === "cd");
    const targets = cd ? [...new Set(readings.map(([, target]) => (target && !target.filled ? target.value : "")).filter(Boolean))] : [];
    const words = [...new Set(readings.flatMap((reading) => reading.slice(cd ? 2 : 1).filter((word) => !word.filled).map((word) => word.value)))];
    return { cd, targets, words };
  });
  lastSegmentWords = { command, segments };
  return segments;
};
// A cd may fail (its folder missing, or not yet made), so the folders the
// command stands in before it stay in the set beside where it lands. Past
// kMaxCdFolders the walk stops with kCdTooManyToCheck, refused like a glob
// too big to check.
const kMaxCdFolders = 64;
const kCdTooManyToCheck = "cd_too_many";
const cdCapRefusal = (name) => ({ action: (name === "process" ? "input" : "a command") + " whose cd steps leave more folders than the guard checks", cdCap: true });
const wordReachOf = (command, { bases, fsModule, reaches }) => {
  let here = bases;
  for (const { cd, targets, words } of segmentWordsOf(command)) {
    if (targets.some((target) => reaches(target, here))) return true;
    for (const word of words) {
      if (word.startsWith("-")) continue;
      if (reaches(word.replace(/^\d*[<>]+&?/, ""), here)) return true;
    }
    if (!cd) continue;
    const next = targets.flatMap((target) => landingsOf(target, here, fsModule)).filter((file) => path.posix.isAbsolute(file));
    if (next.length) here = [...new Set([...here, ...next])];
    if (here.length > kMaxCdFolders) return kCdTooManyToCheck;
  }
  return false;
};

const kRedirectWord = /^\d*(?:&?>>?|<<?<?|>&|<&)/;
const kRedirectOperator = /^\d*(?:&?>>?|<<?<?|>&|<&)$/;
// The words after an openclaw word, without redirects and their targets.
const withoutRedirects = (words) => {
  const out = [];
  for (let i = 0; i < words.length; i += 1) {
    if (kRedirectOperator.test(words[i].value)) {
      i += 1;
      continue;
    }
    if (!kRedirectWord.test(words[i].value)) out.push(words[i]);
  }
  return out;
};

const kOpenclawWord = /(^|\/)openclaw$/i;
// A single simple command of a program that only reads or prints and never
// runs another one: no operator, redirect, substitution, subshell, brace or
// escape anywhere, and $ only as a plain $NAME expansion (which the shell
// never parses as a command). There an openclaw word is an argument
// (grep -rn openclaw $DIR) and changes nothing. Every other command is read
// openclaw-anywhere, so a launcher or shell form this does not know fails
// closed.
const kArgumentOnlyCommands = new Set([...kReadOnlyCommands, "echo", "printf", "journalctl"]);
const argumentOnlyCommand = (command) => {
  const text = String(command);
  if (/[\x60(){}<>|;&\\\n]/.test(text) || /\$(?![A-Za-z_])/.test(text)) return false;
  const first = text.trim().split(/\s+/)[0].replace(/["']/g, "");
  return kArgumentOnlyCommands.has(commandNameOf(first) || "");
};
const kAnchorGroups = /^(config|plugins|gateway)$/i;

// An openclaw CLI change that can drop or reload the guard, in any openclaw
// word of any segment. Every word after openclaw is scanned for the group
// (config, plugins, gateway), as the guard did before; a word up to the key
// that the shell fills in at run time could be anything, so it counts as a
// change, and so does a config set or unset with no key on its line (xargs)
// or from a batch file, config patch, and a gateway call of a config or
// plugins write. A bracket key is read as its dotted form. When a path under
// the box's .openclaw directory holds a part the shell fills in, the refusal
// names that path rather than an openclaw command, since that is what a
// plain write looks like.
const filledInPathUnder = (command, dir) => Boolean(dir) && new RegExp(dir.replace(/[^\w/-]/g, "\\$&") + "/[^\\s;&|<>]*(?:\\$|\x60)").test(command);
const openclawAnchorOf = (command, { openclawDir = "" } = {}) => {
  if (argumentOnlyCommand(command)) return null;
  const { readings } = braceReadingsOf(command);
  for (const [index, segment] of shellSegmentsOf(command).entries()) {
    for (const words of [shellWordsOf(segment), ...(readings[index] || [])]) {
      const starts = words.map((word, index) => (kOpenclawWord.test(word.value) ? index : -1)).filter((index) => index >= 0);
      if (!starts.length && words[0]?.dynamic && words.some((word) => kAnchorGroups.test(word.value))) {
        return filledInPathUnder(command.replace(/["']/g, ""), openclawDir) ? "a path the shell fills in under " + openclawDir : "openclaw command the shell fills in";
      }
      for (const at of starts) {
        const change = openclawInvocationAnchorOf(withoutRedirects(words.slice(at + 1)));
        if (change) return change;
      }
    }
  }
  return null;
};

const openclawInvocationAnchorOf = (words) => {
  let group = -1;
  for (let i = 0; i < words.length; i += 1) {
    if (words[i].dynamic) return "openclaw command with a part the shell fills in";
    if (kAnchorGroups.test(words[i].value)) {
      group = i;
      break;
    }
  }
  if (group < 0) return null;
  const name = words[group].value.toLowerCase();
  const after = words.slice(group + 1);
  const rest = after.filter((word) => word.dynamic || !word.value.startsWith("-"));
  if (rest[0]?.dynamic) return "openclaw " + name + " with a part the shell fills in";
  const verb = (rest[0]?.value || "").toLowerCase();
  const subjects = rest.slice(1);
  const dynamic = (word) => Boolean(word?.dynamic) || /[$*?]/.test(word?.value || "");
  if (name === "config") {
    if (verb === "apply" || verb === "patch") return "openclaw config " + verb;
    if (verb !== "set" && verb !== "unset") return null;
    if (after.some((word) => /^--batch/i.test(word.value))) return "openclaw config " + verb + " from a batch";
    const key = String(subjects[0]?.value || "").replace(/\[([^\]]+)\]/g, ".$1");
    return !key || dynamic(subjects[0]) || kGuardConfigKey.test(key) ? "openclaw config " + verb + " " + (safe(key, 80) || "with no key") : null;
  }
  if (name === "gateway") {
    if (verb !== "call") return null;
    const method = String(subjects[0]?.value || "").toLowerCase();
    const write = !method || dynamic(subjects[0]) || /^(config\.(apply|patch|set|unset)|plugins\.(install|uninstall|disable|enable|update|reload))/.test(method);
    return write ? "openclaw gateway call " + (safe(method, 80) || "with no method") : null;
  }
  const plugin = subjects.map((word) => namedAnchorPluginOf(word.value)).find(Boolean);
  const named = Boolean(plugin) || subjects.some((word) => dynamic(word));
  if (["uninstall", "disable", "update", "install", "reload", "enable"].includes(verb) && (named || (verb !== "install" && verb !== "enable" && !subjects.length))) return "openclaw plugins " + verb + " " + (plugin || "relay-guard");
  return null;
};

// The check main (v0.10.261) made, kept word for word and run on every
// command as well, so nothing it refused is let through, except a literal
// line whose every word is text to its command (textLineOf), where the
// shell runs no openclaw word (GST-2940).
const mainOpenclawAnchorOf = (command) => {
  for (const segment of segmentsOf(command.replace(/["'\\]/g, "").replace(/[\x60(){}]|\$\(/g, " "))) {
    const tokens = segment.split(/\s+/);
    const at = tokens.findIndex((token) => /(^|\/)openclaw$/i.test(token));
    if (at < 0) continue;
    const group = tokens.slice(at + 1).findIndex((token) => /^(config|plugins)$/i.test(token));
    if (group < 0) continue;
    const rest = tokens.slice(at + 2 + group).filter((token) => !token.startsWith("-"));
    const verb = (rest[0] || "").toLowerCase();
    const subjects = rest.slice(1);
    const dynamic = (token) => /[$*?]/.test(token || "");
    if (tokens[at + 1 + group].toLowerCase() === "config") {
      if (verb === "apply") return "openclaw config apply";
      const key = String(rest[1] || "").replace(/\[([^\]]+)\]/g, ".$1");
      if ((verb === "set" || verb === "unset") && (dynamic(key) || kGuardConfigKey.test(key))) return "openclaw config " + verb + " " + safe(key, 80);
      continue;
    }
    if (["uninstall", "disable", "update", "install"].includes(verb) && (subjects.some((token) => token.toLowerCase().includes(kGuardPluginId) || dynamic(token)) || verb !== "install" && !subjects.length)) {
      return "openclaw plugins " + verb + " relay-guard";
    }
  }
  return null;
};

// The free-text options of openclaw's messaging commands: what they carry
// is a message, never a command or a key.
const kFreeTextOptions = new Set(["-m", "--message", "--text", "--caption"]);
const kFreeTextOptionPrefix = /^(--message|--text|--caption)=/;

// A command made only of literal openclaw agent and openclaw message send
// invocations, with their free text dropped, or null. Only literal words
// qualify (literalSegmentsOf: no expansion, substitution or redirect beyond
// /dev/null and 2>&1), so the dropped text can never run.
const messagingCommandOf = (command) => {
  const segments = literalSegmentsOf(command);
  if (!segments || !segments.length) return null;
  const kept = [];
  for (const { words, redirects } of segments) {
    if (!redirects.every(({ op, target }) => op === ">&" || target === "/dev/null")) return null;
    const values = words.map((word) => word.value);
    if (!kOpenclawWord.test(values[0] || "")) return null;
    const group = values.findIndex((value, index) => index > 0 && !value.startsWith("-"));
    const name = (values[group] || "").toLowerCase();
    if (name !== "agent" && !(name === "message" && (values[group + 1] || "").toLowerCase() === "send")) return null;
    const out = [];
    for (let i = 0; i < values.length; i += 1) {
      if (kFreeTextOptions.has(values[i])) {
        i += 1;
        continue;
      }
      if (!kFreeTextOptionPrefix.test(values[i])) out.push(values[i]);
    }
    kept.push(out.join(" "));
  }
  return kept.join("\n");
};

// True when a literal command only reads: every segment is on the read-only
// list and nothing is written anywhere but /dev/null.
const literalReadOnlyOf = (command) => {
  const segments = literalSegmentsOf(command);
  return Boolean(segments) && segments.every(({ words, redirects }) => {
    const first = words[0]?.value || "";
    const name = kGlobChars.test(first) ? null : commandNameOf(first);
    return Boolean(name) && kReadOnlyCommands.has(name) && redirects.every(({ op, target }) => op === ">&" || target === "/dev/null");
  });
};

// Whether an exec workdir lands inside the anchor (the relay's directory or
// AlphaClaw's installed code), from every base a relative workdir can be
// resolved from.
const workdirUnderAnchor = (workdir, { rootDir, agentId, fsModule, dirs }) => {
  const bases = writeBasesOf({ rootDir, agentId, fsModule });
  return workdirLandingsOf(workdir, bases, fsModule).some((file) => underAnchor(file, dirs));
};
// Every folder an exec workdir can land on, from every base. OpenClaw
// 2026.11.4 never expands a leading ~ in a workdir, it joins it onto the
// workspace like any relative path, so ~/x counts both as <base>/~/x and as
// the home folder's x.
const workdirLandingsOf = (workdir, bases, fsModule) => {
  const dir = typeof workdir === "string" ? workdir.trim() : "";
  if (!dir) return [];
  const spelled = dir.replace(/\/+$/, "") || "/";
  return [...new Set([spelled, ...(spelled.startsWith("~") ? ["./" + spelled] : [])].flatMap((value) => landingsOf(value, bases, fsModule)))];
};

// A file the live openclaw.json reads through $include (not the root file
// itself), named by path or by base name in a shell command.
const includedFileNamedIn = (plain, rootDir, fsModule) => {
  for (const root of liveConfigsOf(rootDir)) {
    const { files } = resolveConfigGraph(root, fsModule);
    for (const file of files) {
      if (file === root || realOf(root, fsModule) === file) continue;
      const name = path.posix.basename(file);
      if (plain.includes(file) || new RegExp("(?:^|[^\\w.-])" + name.replace(/[^\w-]/g, "\\$&") + "(?![\\w.-])").test(plain)) return file;
    }
  }
  return null;
};

const kRelayNameCommand = /(?:^|[^\w.-])alphaclaw(?:\.js)?\s+relay\s+name(?![\w-])/;

// What an exec command, input typed into a process or an automations change
// does to the anchor, or null. A literal openclaw agent or message send is
// judged without its free text, so a message that mentions config or
// plugins is not a change. An exec whose workdir lies inside the anchor is
// a change unless it only reads. An exec line that only reads
// (textLineOf "read") changes nothing, whatever it names, as the read tool
// does not; on a line that also prints or writes notes (textLineOf "text")
// no word is read as an openclaw command, and the path rules still apply.
const commandAnchorOf = (command, { rootDir, dirs, literalOptions, env, workdir }) => {
  const customEnv = env && typeof env === "object" ? Object.keys(env) : [];
  const envName = customEnv.find((key) => kAnchorEnvNames.test(key));
  if (envName) return "set " + envName + " for a command";
  if (literalOptions && workdirUnderAnchor(workdir, { ...literalOptions, dirs }) && !(customEnv.length === 0 && literalReadOnlyOf(command))) {
    return "run a command inside AlphaClaw's relay or install files or a credential store";
  }
  const textLine = Boolean(literalOptions) && !customEnv.length && textLineOf(command, literalOptions);
  if (textLine === "read") return null;
  const text = messagingCommandOf(command) ?? command;
  const braced = braceTextOf(text);
  const plain = (braced ? text + "\n" + braced : text).replace(/\\\n/g, "").replace(/["'\\]/g, "");
  const openclaw = textLine ? null : openclawAnchorOf(text, { openclawDir: rootDir ? path.join(rootDir, ".openclaw") : "" }) || mainOpenclawAnchorOf(command) || (braced && mainOpenclawAnchorOf(braced));
  if (openclaw) return openclaw;
  // A connection never picks the name its owner knows it by.
  if (kRelayNameCommand.test(plain)) return "change a relay connection's display name";
  const literal = literalOptions && !customEnv.length && literalReadOrNoteOf(command, literalOptions);
  if (literal) return null;
  if (braceReadingsOf(text).unchecked) return "change relay trust through a brace list too large to check";
  const named = kAnchorEnvNames.exec(plain);
  if (named) return "change " + named[1];
  if (dirs.some((dir) => plain.includes(dir + "/") || plain.endsWith(dir) || plain.includes(dir + " "))) return "change AlphaClaw's relay or install files or a credential store";
  const shell = kAnchorShell.exec(plain) || kSqliteRelayDb.exec(plain);
  if (shell) return "change " + safe(shell.slice(1).find(Boolean), 80);
  if (/(?:^|[^\w.-])openclaw\.json(?![\w.-])/i.test(plain)) return "change openclaw.json from a shell command";
  const included = includedFileNamedIn(plain, rootDir, literalOptions?.fsModule || fs);
  if (included) return "change " + safe(path.posix.basename(included), 80) + " (openclaw.json includes it) from a shell command";
  return null;
};

// The plugins tool's changes (OpenClaw 2026.11.2 PluginsToolSchema) that can
// drop or reload the guard: any change naming it, and a disable, uninstall
// or reload that names no plugin.
const kPluginToolChanges = Object.freeze(["install", "enable", "disable", "uninstall", "reload", "reloadandresume"]);
const pluginToolAnchorOf = (input) => {
  const action = String(input.action || "").trim().toLowerCase();
  if (!kPluginToolChanges.includes(action)) return null;
  const named = [input.pluginId, input.packageName, input.query].filter((entry) => typeof entry === "string" && entry.trim());
  const plugin = named.map(namedAnchorPluginOf).find(Boolean);
  if (plugin) return "plugins " + action + " " + plugin;
  if (action !== "install" && action !== "enable" && !named.length) return "plugins " + action + " with no plugin named";
  return null;
};

// The relay's files (GST-2336): its keys (the engine's agent keys in
// secrets.json, the owner-provenance signing key, the loopback route's
// secret), its SQLite databases (every thread's messages, grants and
// bindings) and their Back up now copies (<stamp>-relay-backup). No relay
// session reads or changes them, whatever its tier: a held key would let a
// delegate act as the box's relay agent or sign owner provenance, a database
// holds other threads' conversations, and what a relay turn reads ends up in
// a remote thread's transcript. So a read tool on one, and any exec or input
// typed into a running process that reaches them, is refused outright with
// nothing asked of the owner. An exec reaches them when it names a key or a
// relay database anywhere, names the relay's directory or a path segment
// relay (a cd into it, a glob in it, a recursive grep of it), runs with a
// workdir inside it, or has a word that lands there through a symlink. Only
// a literal listing (ls, stat, cd, pwd, test) of the directory and a literal
// note that merely mentions a name are let through. A command that builds the
// path at run time (a variable, a glob with no relay in it, a script) is not
// caught; the real boundary is the files' owner (see the design doc).
const kRelayKeyFiles = Object.freeze(["secrets.json", "provenance-key.json", "internal.secret", "bridge.db", "remote.db", "relaycast.db", "archive.db", "tailscaled.state"]);
const kRelayKeyName = /(?:^|[^\w.-])(provenance-key\.json|internal\.secret|tailscaled\.state|(?:bridge|remote|relaycast|archive)\.db)(?:-wal|-shm|-journal)?(?![\w.-])/;
const kRelayBackupWord = /(?:^|[^\w.-])[\w.-]*-relay-backup(?:\.partial)?(?:\/|$|[^\w.-])/;
const kListingCommands = new Set(["ls", "stat", "cd", "pwd", "test", "true"]);
const kNoteCommands = new Set(["echo", "printf"]);
const isRelayBackupName = (name) => /-relay-backup(?:\.partial)?$/.test(name);
const isRelayDirName = (name) => name === "relay" || isRelayBackupName(name);
// A path read without splitting it (GST-3439: a 100 KB word is one path).
const kRelayDirSegment = /(?:^|\/)(?:relay|[^/]*-relay-backup(?:\.partial)?)\//;
const kRelayBackupSegment = /-relay-backup(?:\.partial)?(?:\/|$)/;
const relayFileOf = (file, relayDirs) => {
  let end = file.length;
  while (end > 0 && file[end - 1] === "/") end -= 1;
  const start = file.lastIndexOf("/", end - 1) + 1;
  const last = file.slice(start, end);
  if (last && kRelayKeyFiles.includes(last.replace(/-(wal|shm|journal)$/, "")) && kRelayDirSegment.test(file.slice(0, start))) return last;
  return relayDirs.some((dir) => file === dir || file.startsWith(dir + "/")) ? path.posix.basename(file) || "relay" : null;
};
const relayReachOf = (command, { relayDirs, bases, fsModule, inRelay }) => {
  const plain = command.replace(/\\\n/g, "").replace(/["'\\]/g, "");
  const named = kRelayKeyName.exec(plain);
  if (named) return named[1];
  if (inRelay || kRelayBackupWord.test(plain) || relayDirs.some((dir) => plain.includes(dir)) || /(?:^|[\s=:])[^\s]*\.alphaclaw\/relay(?:\/|$|\s)/.test(plain)) return "relay directory";
  // Every word is resolved the way the shell would from where the command
  // stands, following cd, so a cd into the root then relay, a ../../relay
  // from the workspace or a symlink in the workspace all count; a glob counts
  // by the directory it starts in and by every path it matches.
  let tooMany = false;
  const isRelayFile = (file) => Boolean(relayFileOf(file, relayDirs)) || kRelayBackupSegment.test(file);
  const near = (dir) => relayDirs.some((relay) => relay.startsWith(dir === "/" ? "/" : dir + "/")) || dir.split("/").some(isRelayDirName);
  const reaches = (word, here) => {
    if (!kGlobChars.test(word)) return landingsOf(word, here, fsModule).some(isRelayFile);
    if (landingsOf(path.posix.dirname(word.slice(0, word.search(kGlobChars)) + "x"), here, fsModule).some(isRelayFile)) return true;
    const hit = globReachOf(word, { here, fsModule, isHit: isRelayFile, near, hitName: isRelayBackupName, spelledDirs: relayDirs });
    if (hit === kGlobTooManyToCheck) tooMany = true;
    return hit === true;
  };
  const hit = wordReachOf(command, { bases, fsModule, reaches });
  if (hit) return hit === true ? "relay directory" : hit;
  return tooMany ? kGlobTooManyToCheck : null;
};
// The guest notes broker's files (GST-2662): <root>/guest-writes holds the
// loopback routes' secret, the broker's gbrain OAuth client and its claims
// database. Every file there is refused like the relay's keys, for every
// tier: a held client secret writes the brain's guests source as the broker,
// and a held route secret mints a member's claim. An exec reaches them when
// it names the directory or a path segment guest-writes, runs with a workdir
// inside it, or has a word that lands there (following cd, symlinks and a
// glob's starting directory). The same literal listing and note exemptions
// apply. Writes there are anchor changes (anchorDirsOf). The same check
// covers the other credential stores (GST-3848): AlphaClaw's Google
// Workspace state, GBrain's vault and broker socket folder, and OpenClaw's
// state database with its -wal, -shm and -journal files (credentialStoresOf).
const kGuestWritesWord = /(?:^|[^\w.-])guest-writes(?:\/|$|[^\w.-])/;
const kGlobExpandLimit = 2000;
// What storesReachOf returns for a glob it gave up on: past
// kGlobExpandLimit symlinks or folders it would have to follow. Refused, with
// its own reason (GST-3423).
const kGlobTooManyToCheck = "glob_too_many";
const globSegmentMatcher = (segment) => {
  if (!kGlobChars.test(segment)) return (name) => segment === name;
  let pattern = null;
  try {
    pattern = new RegExp("^" + segment.replace(/[.+^$(){}|\\]/g, "\\$&").replace(/\[!/g, "[^").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]") + "$");
  } catch {}
  const dotted = segment.startsWith(".");
  return (name) => (name.startsWith(".") && !dotted ? false : pattern ? pattern.test(name) : segment === name);
};
const globSegmentMatches = (segment, name) => globSegmentMatcher(segment)(name);
const underDirs = (file, dirs) => dirs.some((dir) => file === dir || file.startsWith(dir + "/"));
// Whether a glob word, walked from the folders in here, matches a path that
// isHit accepts: true, kGlobTooManyToCheck once it would have to follow more
// than kGlobExpandLimit symlinks or folders, else false. A glob that spells
// one of spelledDirs counts before anything is listed. near says whether an
// entry of a folder can be a hit by its name alone; elsewhere only symlinks
// and folders are looked at.
const globReachOf = (word, { here, fsModule, isHit, near = () => true, hitName = () => false, spelledDirs = [] }) => {
  const slash = word.lastIndexOf("/", word.search(kGlobChars));
  const start = slash < 0 ? "." : word.slice(0, slash) || "/";
  const rest = word.slice(slash + 1).split("/").filter(Boolean);
  const dirs = landingsOf(start, here, fsModule);
  const lands = (files) => files.some((file) => landingsOf(file, here, fsModule).some(isHit));
  const spelled = dirs.some((dir) =>
    spelledDirs.some((target) => {
      if (underDirs(dir, [target])) return true;
      const prefix = dir === "/" ? "/" : dir + "/";
      if (!target.startsWith(prefix)) return false;
      const parts = target.slice(prefix.length).split("/");
      return parts.length <= rest.length && parts.every((part, i) => globSegmentMatches(rest[i], part));
    }),
  );
  if (spelled) return true;
  // Each folder is read once, where it lands. A match that is not a symlink
  // lands where its folder lands, so it is checked by name, and kept for
  // the next segment only when it is a folder; only symlinks and folders
  // count toward the expansion limit (GST-3423: a brain folder of 31,000
  // pages was refused).
  let found = dirs;
  for (const [index, segment] of rest.entries()) {
    const last = index === rest.length - 1;
    const matches = globSegmentMatcher(segment);
    const next = [];
    const read = new Set();
    for (const dir of found) {
      if (!kGlobChars.test(segment)) {
        next.push(segment === ".." && dir.startsWith("/") ? path.posix.dirname(landingOf(dir, fsModule)) : path.posix.join(dir, segment));
        continue;
      }
      if (!dir.startsWith("/")) continue;
      const landed = landingOf(dir, fsModule).replace(/\/+$/, "") || "/";
      if (read.has(landed)) continue;
      read.add(landed);
      if (isHit(landed)) return true;
      const byName = near(landed);
      let entries = [];
      try {
        entries = fsModule.readdirSync(landed, { withFileTypes: true });
      } catch {}
      for (const entry of entries) {
        const name = String(entry?.name ?? entry);
        if (!matches(name)) continue;
        if (hitName(name) || (byName && isHit(path.posix.join(landed, name)))) return true;
        const plain = typeof entry?.isSymbolicLink === "function" && !entry.isSymbolicLink();
        if (plain && (last || !entry.isDirectory())) continue;
        next.push(path.posix.join(landed, name));
      }
    }
    if (next.length > kGlobExpandLimit) return kGlobTooManyToCheck;
    if (lands(next)) return true;
    found = next;
  }
  return false;
};
// The credential stores refused like the guest notes broker's files: each
// has the paths that are its files or folders, the word that names it in a
// command, a label for the refusal and a name for a read tool's refusal.
const kGbrainCredentialWord = /(?:^|[^\w.-])(?:\.gbrain|\$\{?GBRAIN_HOME\}?)\/(?:credentials\.json(?![\w.-])|(?:run|connectors)(?:\/|$|[^\w.-]))|(?:^|[^\w.-])google\.sock(?![\w.-])/;
const kGbrainUsageWord = /(?:^|[^\w.-])(?:\.gbrain|\$\{?GBRAIN_HOME\}?)\/(?:usage\.sqlite(?:-(?:wal|shm|journal))?(?![\w.-])|usage-spool(?:\/|$|[^\w.-]))|(?:^|[^\w.-])usage-spool\/(?:openclaw|claude_code|hermes|qm)(?:\/|$|[^\w.-])/;
const kGbrainTraceStateWord = /(?:^|[^\w.-])(?:\.(?:echo-hmac-key|trace-key)(?:\.[\w.-]+)?(?![\w.-])|(?:(?:\.gbrain|\$\{?GBRAIN_HOME\}?|\$\{?GBRAIN_TRACE_STATE_DIR\}?)\/)?trace-state(?:\/|$|[^\w.-])|\$\{?GBRAIN_TRACE_(?:STATE_DIR|ECHO_HMAC_KEY_PATH|KEY)\}?)/;
const kOpenclawStateDbWord = /(?:^|[^\w.-])openclaw(?:-agent)?\.sqlite(?:-(?:wal|shm|journal))?(?![\w.-])/;
// The words name each file with the folder it sits in, so a project's own
// hook-ingress/ source folder or auth.db is not taken for AlphaClaw's.
const kHookIngressWord = /(?:^|[^\w.-])hook-ingress\/secrets\.json(?![\w.-])/;
const kAlphaclawSecretWord = /(?:^|[^\w.-])(?:db\/auth\.db(?:-(?:wal|shm|journal))?|\.alphaclaw\/(?:legacy-session\.json|agent-admin-token))(?![\w.-])/;
const kCliLoginWord = /(?:^|[^\w.-])(?:gh\/hosts\.yml(?![\w.-])|\.(?:config|openclaw)\/circleback(?:\/|$|[^\w.-]))/;
const kGhomeWord = /(?:^|[^\w.-])(?:\.openclaw\/ghome(?:\/|$|[^\w.-])|ghome\.sqlite(?:-(?:wal|shm|journal))?(?![\w.-])|AuthKey_[A-Za-z0-9_-]+\.p8(?![\w.-]))/i;
const credentialStoresOf = (rootDir, fsModule, traceStatePaths = []) => {
  const landed = (files) => [...new Set(files.flatMap((file) => {
    const resolved = path.resolve(file).replace(/\\/g, "/");
    return [resolved, landingOf(resolved, fsModule).replace(/\/+$/, "")];
  }))];
  return [
    { label: "the guest notes broker's files", name: kGuestWritesDirName, word: kGuestWritesWord, paths: rootDir ? landed([path.resolve(rootDir, kGuestWritesDirName)]) : [] },
    { label: "AlphaClaw's Google Workspace state", name: kGoogleWorkspaceDirName, credential: true, word: null, paths: rootDir ? landed([path.resolve(rootDir, kGoogleWorkspaceDirName)]) : [] },
    { label: "GBrain's credential store", name: "credentials.json", credential: true, word: kGbrainCredentialWord, paths: landed(gbrainCredentialPathsOf()) },
    { label: "GBrain's usage ledger", name: "usage.sqlite", credential: true, word: kGbrainUsageWord, pathPattern: kGbrainUsagePathPattern, paths: landed(gbrainUsageSidecarPathsOf(rootDir)) },
    { label: "GBrain's trace key and state store", name: ".echo-hmac-key", credential: true, word: kGbrainTraceStateWord, fileName: kGbrainTraceStateFileName, pathPattern: kGbrainTraceStatePathPattern, paths: landed(gbrainTraceStatePathsOf(rootDir, traceStatePaths)) },
    { label: "OpenClaw's state database", name: "openclaw.sqlite", credential: true, word: kOpenclawStateDbWord, fileName: kOpenclawDbName, paths: landed(openclawStateDbPathsOf(rootDir, fsModule)) },
    { label: "GHome's key and database store", name: "ghome", credential: true, word: kGhomeWord, fileName: kGhomeFileName, paths: landed(ghomePathsOf(rootDir)) },
    { label: "AlphaClaw's webhook secret store", name: "hook-ingress", credential: true, word: kHookIngressWord, paths: landed(hookIngressPathsOf(rootDir)) },
    { label: "AlphaClaw's sign-in and admin key store", name: "auth.db", credential: true, word: kAlphaclawSecretWord, paths: landed(alphaclawSecretPathsOf(rootDir)) },
    { label: "a command-line tool's login store", name: "hosts.yml", credential: true, word: kCliLoginWord, paths: landed(cliLoginPathsOf(rootDir)) },
  ].filter((store) => store.paths.length);
};
const holdsFile = (store, file) => underDirs(file, store.paths) || Boolean(store.fileName?.test(path.posix.basename(file))) || Boolean(store.pathPattern?.test(file));
const namesPath = (plain, file) => {
  let at = plain.indexOf(file);
  while (at >= 0) {
    if (!/[\w.-]/.test(plain[at + file.length] || "")) return true;
    at = plain.indexOf(file, at + 1);
  }
  return false;
};
// Whether a command reaches one of the credential stores, in one walk of its
// words for all of them: the store it reaches, kGlobTooManyToCheck or
// kCdTooManyToCheck, or null. A glob too big to check counts only once no
// other word reaches a store, so a real reach keeps its own reason.
const storesReachOf = (command, { stores, inStores, bases, fsModule }) => {
  const plain = command.replace(/\\\n/g, "").replace(/["'\\]/g, "");
  const named = stores.find((store, i) => inStores[i] || store.word?.test(plain) || store.paths.some((file) => namesPath(plain, file)));
  if (named) return named;
  const allPaths = stores.flatMap((store) => store.paths);
  const storeOf = (file) => stores.find((store) => holdsFile(store, file)) || null;
  const near = (dir) => allPaths.some((file) => file.startsWith(dir === "/" ? "/" : dir + "/"));
  let found = null;
  let tooMany = false;
  const isHit = (file) => {
    const store = storeOf(file);
    if (store && !found) found = store;
    return Boolean(store);
  };
  const reaches = (word, here) => {
    const hit = kGlobChars.test(word) ? globReachOf(word, { here, fsModule, isHit, near, spelledDirs: allPaths }) : landingsOf(word, here, fsModule).some(isHit);
    if (hit === kGlobTooManyToCheck) tooMany = true;
    return hit === true;
  };
  const hit = wordReachOf(command, { bases, fsModule, reaches });
  if (hit === kCdTooManyToCheck) return hit;
  if (hit) return found || stores[0];
  return tooMany ? kGlobTooManyToCheck : null;
};
// The folders an exec's relative words start from: its workdir where it
// lands (an absolute one as it is, a relative one from every base), else the
// bases. A leading ~ counts both ways (workdirLandingsOf).
const execBasesOf = (name, input, bases, fsModule) => {
  const workdir = name === "exec" && typeof input.workdir === "string" ? input.workdir.trim() : "";
  if (!workdir) return bases;
  const dirs = workdirLandingsOf(workdir, bases, fsModule).filter((dir) => path.posix.isAbsolute(dir));
  return dirs.length ? dirs : bases;
};
const globCapRefusal = (name) => ({ action: (name === "process" ? "input" : "a command") + " whose glob matches too many entries to check", globCap: true });
const allowedMention = (command) => {
  const segments = literalSegmentsOf(command);
  if (!segments || !segments.length) return false;
  if (segments.every(({ words, redirects }) => kListingCommands.has(commandNameOf(words[0]?.value || "") || "") && redirects.every(({ op, target }) => op === ">&" || target === "/dev/null"))) return "listing";
  return segments.every(({ words }) => kNoteCommands.has(commandNameOf(words[0]?.value || "") || "")) && !kRelayBackupWord.test(command) ? "note" : false;
};
const storesKeyRead = ({ name, input, stores, bases, rootDir, agentId, fsModule }) => {
  if (!stores.length) return null;
  const found = (store, action) => ({ action, ...(store.credential ? { credential: store.label } : {}) });
  if (name === "read") {
    for (const file of pathsOf(name, input).flatMap((value) => landingsOf(value, bases, fsModule))) {
      const store = stores.find((entry) => holdsFile(entry, file));
      if (store) return found(store, name + " " + safe(path.posix.basename(file) || store.name, 80));
    }
    return null;
  }
  if (name !== "exec" && name !== "process") return null;
  const command = name === "exec"
    ? typeof input.command === "string" ? input.command : Array.isArray(input.command) ? input.command.join(" ") : ""
    : processTextOf(input);
  if (!command) return null;
  const workdir = name === "exec" && typeof input.workdir === "string" ? input.workdir.trim() : "";
  const inStores = stores.map((store) => Boolean(workdir) && workdirUnderAnchor(workdir, { rootDir, agentId, fsModule, dirs: store.paths }));
  const reach = storesReachOf(command, { stores, inStores, bases: execBasesOf(name, input, bases, fsModule), fsModule });
  if (!reach) return null;
  const mention = allowedMention(command);
  const inStore = inStores.some(Boolean);
  if (name === "exec" && (mention === "listing" || (mention === "note" && !inStore))) return null;
  if (reach === kGlobTooManyToCheck) return globCapRefusal(name);
  if (reach === kCdTooManyToCheck) return cdCapRefusal(name);
  return found(reach, (name === "process" ? "input that reaches " : "a command that reaches ") + reach.label);
};
// A process's environment (GST-2910): /proc/<pid>/environ, /proc/self/environ
// and /proc/<pid>/task/<tid>/environ hold every variable a process started
// with, the box's keys and tokens included. Its command line (cmdline,
// GST-3848) is refused the same way: a tool that takes a token only as a
// flag, such as gwscli's --oauth_token, shows it there. A program that prints
// command lines (ps, pgrep -a) is not caught; only the owner's own thread
// runs programs (GST-2661). Refused like the relay's files,
// for every tier: a read tool on one, and an exec or input typed into a
// running process that reaches one. An exec reaches one when it names /proc
// and an environ or cmdline path segment anywhere (a pid the shell fills in, a glob or
// a brace list too), or has a word that lands on one from where the command
// stands (following cd, symlinks and a glob's starting directory). The same
// literal listing and note exemptions apply. This is defense in depth: the
// uid is the boundary, and wm-guards refuses these reads on the box too.
const kEnvironFile = /^\/proc\/[^/]+\/(?:task\/[^/]+\/)?(?:environ|cmdline)$/;
const kEnvironShapes = Object.freeze(["environ", "cmdline"].flatMap((file) => [["proc", null, file], ["proc", null, "task", null, file]]));
const kProcWord = /(?:^|[^\w.-])\/proc(?![\w.-])/;
const kEnvironWord = /(?:^|[^\w.-])(?:environ|cmdline)(?![\w.-])/;
const environGlobReaches = (word, here, fsModule) => {
  const slash = word.lastIndexOf("/", word.search(kGlobChars));
  const start = slash < 0 ? "." : word.slice(0, slash) || "/";
  const rest = word.slice(slash + 1).split("/").filter(Boolean);
  return landingsOf(start, here, fsModule).some((dir) => {
    const segments = [...dir.split("/").filter(Boolean), ...rest];
    if (segments.some((segment) => segment.includes("**"))) return globSegmentMatches(segments[0], "proc");
    return kEnvironShapes.some((shape) => shape.length === segments.length && shape.every((name, index) => name === null || globSegmentMatches(segments[index], name)));
  });
};
const isEnvironFile = (file) => kEnvironFile.test(file);
const nearEnviron = (dir) => /^\/proc\/[^/]+(?:\/task\/[^/]+)?$/.test(dir);
const environReachOf = (command, { bases, fsModule }) => {
  const plain = command.replace(/\\\n/g, "").replace(/["'\\]/g, "");
  if (kProcWord.test(plain) && kEnvironWord.test(plain)) return true;
  let tooMany = false;
  const reaches = (word, here) => {
    if (!kGlobChars.test(word)) return landingsOf(word, here, fsModule).some(isEnvironFile);
    if (environGlobReaches(word, here, fsModule)) return true;
    const hit = globReachOf(word, { here, fsModule, isHit: isEnvironFile, near: nearEnviron });
    if (hit === kGlobTooManyToCheck) tooMany = true;
    return hit === true;
  };
  const hit = wordReachOf(command, { bases, fsModule, reaches });
  if (hit) return hit;
  return tooMany ? kGlobTooManyToCheck : false;
};
const environKeyRead = ({ name, input, bases, fsModule }) => {
  if (name === "read") return pathsOf(name, input).flatMap((value) => landingsOf(value, bases, fsModule)).some((file) => kEnvironFile.test(file)) ? { action: "read a process's environment or command line", environ: true } : null;
  if (name !== "exec" && name !== "process") return null;
  const command = name === "exec"
    ? typeof input.command === "string" ? input.command : Array.isArray(input.command) ? input.command.join(" ") : ""
    : processTextOf(input);
  if (!command) return null;
  const reach = environReachOf(command, { bases: execBasesOf(name, input, bases, fsModule), fsModule });
  if (!reach) return null;
  if (name === "exec" && allowedMention(command)) return null;
  if (reach === kGlobTooManyToCheck) return globCapRefusal(name);
  if (reach === kCdTooManyToCheck) return cdCapRefusal(name);
  return { action: (name === "process" ? "input that reaches" : "a command that reaches") + " a process's environment or command line", environ: true };
};
// One call's folder listings and link lookups, read once however many of
// its checks walk them.
const onceReadFsOf = (fsModule) => {
  const seen = new Map();
  const once = (method) => (file, options) => {
    const key = method + (options?.withFileTypes ? "+" : "") + "\0" + file;
    if (!seen.has(key)) {
      try {
        seen.set(key, { value: fsModule[method](file, options) });
      } catch (error) {
        seen.set(key, { error });
      }
    }
    const { value, error } = seen.get(key);
    if (error) throw error;
    return value;
  };
  return Object.assign(Object.create(fsModule), { readdirSync: once("readdirSync"), lstatSync: once("lstatSync"), readlinkSync: once("readlinkSync"), [kLandingsCache]: new Map() });
};
// OpenClaw 2026.11.4's media tools read their reference files from disk
// unless they are http(s), data: or media:// references, after dropping a
// leading @ and a MEDIA: prefix as OpenClaw does: image_generate and
// music_generate take image and images, video_generate also video, videos,
// audioRef and audioRefs, each a string or a list. Every reference is checked
// like a read's path, with one set of bases and one filesystem cache for the
// call.
const kMediaReferenceKeys = Object.freeze({
  image_generate: ["image", "images"],
  music_generate: ["image", "images"],
  video_generate: ["image", "images", "video", "videos", "audioRef", "audioRefs"],
});
// OpenClaw takes at most 16 reference images, so a call past this many is
// refused rather than checked one by one inside the guard.
const kMaxMediaReferenceChecks = 256;
const mediaReferencePathsOf = (input, keys) =>
  [
    ...new Set(
      keys
        .flatMap((key) => [input[key]].flat())
        .filter((entry) => typeof entry === "string")
        .map((entry) => entry.trim().replace(/^@\s*/, ""))
        .filter(Boolean),
    ),
  ]
    .map((entry) => (/^media:\/\//i.test(entry) ? entry : entry.replace(/^\s*MEDIA\s*:\s*/i, "").trim()))
    .filter((entry) => entry && !/^(?:https?:|data:|media:\/\/)/i.test(entry))
    .map((entry) => {
      if (!/^file:/i.test(entry)) return entry;
      try {
        return fileURLToPath(entry);
      } catch {
        return entry;
      }
    });
const classifyKeyRead = ({ toolName, params = {}, rootDir = "", agentId = "", traceStatePaths = [], fsModule: baseFs = fs } = {}) => {
  const name = String(toolName || "").trim().toLowerCase();
  const input = params && typeof params === "object" ? params : {};
  const fsModule = onceReadFsOf(baseFs);
  const relayDir = rootDir ? path.resolve(rootDir, "relay").replace(/\\/g, "/") : "";
  const relayDirs = anchorDirsOf(rootDir, fsModule, traceStatePaths).filter((dir) => relayDir && (dir === relayDir || path.posix.basename(dir) === "relay"));
  const stores = credentialStoresOf(rootDir, fsModule, traceStatePaths);
  const bases = writeBasesOf({ rootDir, agentId, fsModule });
  const keyReadOf = (name, input) => {
    const hit = storesKeyRead({ name, input, stores, bases, rootDir, agentId, fsModule });
    if (hit && !hit.globCap) return hit;
    return relayKeyRead({ name, input, relayDirs, bases, rootDir, agentId, fsModule }) || hit;
  };
  const referenceKeys = Object.hasOwn(kMediaReferenceKeys, name) ? kMediaReferenceKeys[name] : null;
  if (!referenceKeys) return keyReadOf(name, input);
  const references = mediaReferencePathsOf(input, referenceKeys);
  if (references.length > kMaxMediaReferenceChecks) return { action: name + " with more than " + kMaxMediaReferenceChecks + " reference files, too many to check" };
  for (const reference of references) {
    const hit = keyReadOf("read", { path: reference });
    if (hit) return { ...hit, action: name + " with a reference file that reaches " + (hit.environ ? "a process's environment or command line" : hit.action.replace(/^read /, "")) };
  }
  return null;
};
const relayKeyRead = ({ name, input, relayDirs, bases, rootDir, agentId, fsModule }) => {
  if (name === "read") {
    const hit = pathsOf(name, input).flatMap((value) => landingsOf(value, bases, fsModule)).map((file) => relayFileOf(file, relayDirs)).find((file) => file && kRelayKeyFiles.includes(file.replace(/-(wal|shm|journal)$/, "")));
    return hit ? { action: name + " " + safe(hit, 80) } : environKeyRead({ name, input, bases, fsModule });
  }
  if (name !== "exec" && name !== "process") return null;
  const command = name === "exec"
    ? typeof input.command === "string" ? input.command : Array.isArray(input.command) ? input.command.join(" ") : ""
    : processTextOf(input);
  if (!command) return null;
  const workdir = name === "exec" && typeof input.workdir === "string" ? input.workdir.trim() : "";
  const inRelay = Boolean(workdir) && ((Boolean(relayDirs.length) && workdirUnderAnchor(workdir, { rootDir, agentId, fsModule, dirs: relayDirs })) || workdirLandingsOf(workdir, bases, fsModule).some((file) => file.split("/").some(isRelayBackupName)));
  const reach = relayReachOf(command, { relayDirs, bases: execBasesOf(name, input, bases, fsModule), fsModule, inRelay });
  const mention = reach ? allowedMention(command) : false;
  const mentionOnly = name === "exec" && (mention === "listing" || (mention === "note" && !inRelay));
  if (reach === kCdTooManyToCheck && !mentionOnly) return cdCapRefusal(name);
  if (!reach || mentionOnly || reach === kGlobTooManyToCheck || reach === kCdTooManyToCheck) {
    const environ = environKeyRead({ name, input, bases, fsModule });
    return reach === kGlobTooManyToCheck && !mentionOnly && (!environ || environ.globCap) ? globCapRefusal(name) : environ;
  }
  return { action: (name === "process" ? "input that reaches the relay's " : "a command that reaches the relay's ") + (reach === "relay directory" ? "directory" : safe(reach, 80)) };
};

// An anchor change that classifyRisk rated below high, as the high-risk call
// it is for a delegate the owner confirms (GST-2336): the same action, and a
// target bound to this exact call.
const anchorRisk = ({ anchor, params }) => ({ kind: "high", action: anchor.action, target: safe(anchor.action, 200) + " #" + commandHash(JSON.stringify(params || {})) });

// skill_workshop (OpenClaw 2026.11.4) writes a learned skill under
// <agentDir>/workshop-skills/<name>/ and its saved versions under
// workshop-skills/.archive/<name>/, the agentDir being the agent's configured
// one in the resolved config ($include applied, each live config), else
// <state>/agents/<id>/agent. A live config that cannot be resolved is an
// anchor change. The personal library (target personal) is the gateway's own
// store and takes no path.
const kSkillWorkshopWrites = ["create", "patch", "write_file", "remove_file", "archive", "restore"];
const skillWorkshopAnchorOf = ({ input, rootDir, agentId, dirs, fsModule }) => {
  const action = String(input.action || "").trim().toLowerCase();
  if (input.target !== undefined || !kSkillWorkshopWrites.includes(action)) return null;
  const id = kAgentIdPattern.test(String(agentId || "").trim()) ? String(agentId).trim().toLowerCase() : "main";
  const agentDirs = [path.join(rootDir, ".openclaw", "agents", id, "agent")];
  for (const file of liveConfigsOf(rootDir)) {
    if (readText(file, fsModule) === null) continue;
    const { config } = resolveConfigGraph(file, fsModule);
    if (!config) return { action: "skill_workshop " + action + " with an unresolvable " + path.basename(file) };
    const configured = agentConfigIn(config, id).entry?.agentDir;
    if (typeof configured === "string" && configured.trim()) agentDirs.push(userPathOf(configured));
  }
  const name = String(input.name || "").trim();
  const filePath = typeof input.file_path === "string" && input.file_path.trim() ? input.file_path.trim() : "SKILL.md";
  const files = agentDirs.flatMap((agentDir) => {
    const skillsRoot = path.join(agentDir, "workshop-skills").replace(/\\/g, "/");
    return [path.posix.join(skillsRoot, name, filePath), path.posix.join(skillsRoot, ".archive", name)];
  });
  const hit = files.flatMap((file) => [file, landingOf(file, fsModule)]).find((file) => underAnchor(file, dirs));
  if (hit) return { action: "skill_workshop " + action + " " + safe(path.posix.basename(hit), 80) };
  const text = [input.content, input.new_text].filter((entry) => typeof entry === "string").join("\n");
  const envName = kAnchorEnvNames.exec(text);
  return envName && !kNoteText.test(filePath) ? { action: "skill_workshop " + action + " " + envName[1] } : null;
};

// { action } when the call changes the relay's trust anchor, else null.
const classifyAnchor = ({ toolName, params = {}, rootDir = "", agentId = "", traceStatePaths = [], fsModule = fs } = {}) => {
  const name = String(toolName || "").trim().toLowerCase();
  const input = params && typeof params === "object" ? params : {};
  const dirs = anchorDirsOf(rootDir, fsModule, traceStatePaths);
  if (name === "write" || name === "edit" || name === "apply_patch") {
    const bases = writeBasesOf({ rootDir, agentId, fsModule });
    const values = pathsOf(name, input);
    const landings = [...new Set(values.flatMap((value) => landingsOf(value, bases, fsModule)))];
    const hit = landings.find((file) => underAnchor(file, dirs));
    if (hit) return { action: name + " " + safe(path.posix.basename(hit), 80) };
    if (configChangeTouchesGuard(name, input, landings, rootDir, fsModule)) return { action: name + " openclaw.json or a file it includes (the relay guard's plugin entry)" };
    const text = [input.content, input.input, input.patch, ...editTextsOf(input)].filter((entry) => typeof entry === "string").join("\n");
    const envName = kAnchorEnvNames.exec(text);
    if (envName && !values.every((value) => kNoteText.test(value.trim()))) return { action: name + " " + envName[1] };
    return null;
  }
  if (name === "exec") {
    const command = typeof input.command === "string" ? input.command : Array.isArray(input.command) ? input.command.join(" ") : "";
    const action = command ? commandAnchorOf(command, { rootDir, dirs, literalOptions: { rootDir, agentId, fsModule, workdir: input.workdir }, env: input.env, workdir: input.workdir }) : null;
    return action ? { action } : null;
  }
  if (name === "process") {
    const text = processTextOf(input);
    const action = text ? commandAnchorOf(text, { rootDir, dirs, literalOptions: null }) : null;
    return action ? { action } : null;
  }
  if ((name === "automations" || name === "cron") && kAutomationWriteActions.includes(String(input.action || "").trim().toLowerCase())) {
    const action = commandAnchorOf(JSON.stringify(input), { rootDir, dirs, literalOptions: null });
    return action ? { action: name + " " + String(input.action).toLowerCase() + " that would " + action } : null;
  }
  if (name === "skill_workshop") return rootDir ? skillWorkshopAnchorOf({ input, rootDir, agentId, dirs, fsModule }) : null;
  if (name === "plugins") {
    const action = pluginToolAnchorOf(input);
    return action ? { action } : null;
  }
  return null;
};

// A gateway restart a relay call asks for: "request" when the call is
// exactly one (the gateway tool's restart action, or an exec of nothing but
// alphaclaw admin POST /api/gateway/restart or openclaw gateway restart and
// its options), "embedded" when a command asks for one inside something
// else (a longer command line, a gateway call of a restart method), else
// null. The relay guard runs a "request" from the owner's own thread
// through AlphaClaw's restart ladder (restart.js) and refuses an "embedded"
// one, so no relay turn restarts the gateway around the ladder.
const kAdminRestartPath = /^\/api\/gateway\/restart(?:\?async=1)?$/i;
const isRestartWords = (values) => {
  if (/(^|\/)alphaclaw$/i.test(values[0] || "")) {
    return values[1] === "admin" && (values[2] || "").toUpperCase() === "POST" && kAdminRestartPath.test(values[3] || "") && values.slice(4).every((value) => value.startsWith("-"));
  }
  if (!kOpenclawWord.test(values[0] || "")) return false;
  const at = values.findIndex((value, index) => index > 0 && value.toLowerCase() === "gateway");
  if (at < 0 || (values[at + 1] || "").toLowerCase() !== "restart") return false;
  return values.slice(1, at).every((value, index, before) => value.startsWith("-") || (index > 0 && before[index - 1].startsWith("-") && !before[index - 1].includes("=")));
};
const gatewayRestartOf = ({ toolName, params = {} } = {}) => {
  const name = String(toolName || "").trim().toLowerCase();
  const input = params && typeof params === "object" ? params : {};
  if (name === "gateway") return String(input.action || "").trim().toLowerCase() === "restart" ? "request" : null;
  if (name !== "exec") return null;
  const command = typeof input.command === "string" ? input.command : Array.isArray(input.command) ? input.command.join(" ") : "";
  if (!command.trim()) return null;
  const segments = literalSegmentsOf(command.trim());
  if (segments?.length === 1 && segments[0].redirects.every(({ op, target }) => op === ">&" || target === "/dev/null") && isRestartWords(segments[0].words.map((word) => word.value))) {
    return "request";
  }
  const plain = (messagingCommandOf(command) ?? command).replace(/["'\\]/g, "");
  if (/\balphaclaw\s+admin\s+POST\s+\/api\/gateway\/restart(?![\w\/-])/i.test(plain)) return "embedded";
  if (/\bopenclaw\b[^;&|\n]*\bgateway\s+(?:restart\b|call\s+\S*restart)/i.test(plain)) return "embedded";
  return null;
};

const openBridge = ({ rootDir, fsModule = fs }) => {
  const dbPath = path.join(rootDir, "relay", "bridge.db");
  if (!fsModule.existsSync(dbPath)) return null;
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout = 2000;");
  return db;
};

const newRef = () => "rc_" + crypto.randomBytes(8).toString("hex");

// The owner's own thread's message (GST-2323: an attested delegate, or PR3
// a pinned binding), proven from the bridge's row and remote.db by trust.js,
// never from what the caller passes: "attested", "pinned_binding" or null.
// A check that cannot run is not proof, so the call takes the confirmation
// path.
const ownerThreadBasis = ({ rootDir, sender, messageId, now, fsModule }) => {
  try {
    return require("./trust").ownerThreadBasisOf({ rootDir, sender, messageId, now, fsModule });
  } catch {
    return null;
  }
};

// { admitted, state, ref }. state: "admitted" | "attested" or
// "pinned_binding" (the owner's own thread's call: no row, nothing sent to
// the owner) | "requested" |
// "pending" | "denied" | "too_many" (5 already open) | "unavailable". Never
// throws for a refusal; a database error throws and the guard turns it into
// a deny.
const checkConfirmation = ({ rootDir, sender, messageId, lane = null, generation = null, confirmationRef = null, kind, action, target, now = Date.now(), fsModule = fs }) => {
  if (kind !== "high") return { admitted: true, state: "not_needed", ref: null };
  if (!sender || !messageId || !action || !target) return { admitted: false, state: "unavailable", ref: null };
  const basis = ownerThreadBasis({ rootDir, sender, messageId, now, fsModule });
  if (basis) return { admitted: true, state: basis, ref: null };
  const db = openBridge({ rootDir, fsModule });
  if (!db) return { admitted: false, state: "unavailable", ref: null };
  try {
    const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'relay_confirmations'").get();
    if (!hasTable) return { admitted: false, state: "unavailable", ref: null };
    const generationValue = Number.isInteger(generation) ? generation : null;
    const ref = typeof confirmationRef === "string" && kConfirmationRefPattern.test(confirmationRef) ? confirmationRef : null;
    db.exec("BEGIN IMMEDIATE");
    try {
      const same = "sender = ? AND action = ? AND target = ? AND generation IS ?";
      const confirmed = db
        .prepare("SELECT id FROM relay_confirmations WHERE " + same + " AND state = 'confirmed' AND expires_at > ? AND (message_id = ? OR id = ?) ORDER BY created_at LIMIT 1")
        .get(String(sender), action, target, generationValue, now, String(messageId), ref);
      if (confirmed) {
        db.prepare("UPDATE relay_confirmations SET state = 'spent', spent_at = ?, spent_message_id = ? WHERE id = ? AND state = 'confirmed'").run(now, String(messageId), confirmed.id);
        db.exec("COMMIT");
        return { admitted: true, state: "admitted", ref: confirmed.id };
      }
      const open = db
        .prepare("SELECT id, state FROM relay_confirmations WHERE " + same + " AND state IN ('requested', 'pending') AND expires_at > ? ORDER BY created_at DESC LIMIT 1")
        .get(String(sender), action, target, generationValue, now);
      if (open) {
        db.exec("COMMIT");
        return { admitted: false, state: "pending", ref: open.id };
      }
      const denied = db
        .prepare("SELECT id FROM relay_confirmations WHERE " + same + " AND state = 'denied' AND (message_id = ? OR id = ?) LIMIT 1")
        .get(String(sender), action, target, generationValue, String(messageId), ref);
      if (denied) {
        db.exec("COMMIT");
        return { admitted: false, state: "denied", ref: denied.id };
      }
      const opened = db.prepare("SELECT COUNT(*) AS n FROM relay_confirmations WHERE sender = ? AND state IN ('requested', 'pending') AND expires_at > ?").get(String(sender), now).n;
      if (opened >= kMaxOpenPerSender) {
        db.exec("COMMIT");
        return { admitted: false, state: "too_many", ref: null };
      }
      const id = newRef();
      db.prepare(
        "INSERT INTO relay_confirmations (id, message_id, sender, lane, generation, kind, action, target, state, created_at, expires_at)" +
          " VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'requested', ?, ?)",
      ).run(id, String(messageId), String(sender), lane || null, generationValue, kind, action, target, now, now + kConfirmTtlMs);
      db.exec("COMMIT");
      return { admitted: false, state: "requested", ref: id };
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {}
      throw error;
    }
  } finally {
    db.close();
  }
};

module.exports = { mainOpenclawAnchorOf, textLineOf, classifyRisk, classifyAnchor, classifyKeyRead, anchorRisk, gatewayRestartOf, checkConfirmation, isProtectedPath, protectedTargetsOf, kConfirmTtlMs, kConfirmationRefPattern, kOpenStates, kMaxOpenPerSender, kAutomationReadActions, kAutomationWriteActions };
