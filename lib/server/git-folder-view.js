const fs = require("fs");
const os = require("os");
const path = require("path");
const { readRegularFileBounded } = require("./utils/bounded-file");

// A checkout read through a git directory AlphaClaw makes itself. git never
// opens the checkout's own config: the settings kCopiedKeys names (where it
// pushes, and what format its objects have) are copied into a new config,
// and the refs and objects are linked in to be read. Any other setting a
// checkout holds stays out because it is not on the list.
const kMaxFileBytes = 1024 * 1024;
const kCopiedKeys = [
  /^core\.repositoryformatversion$/,
  /^extensions\.(objectformat|refstorage)$/,
  /^remote\.pushdefault$/,
  /^remote\..+\.(url|pushurl)$/,
  /^branch\..+\.(remote|merge|pushremote)$/,
];
const kHelperKey = /^credential\.(.+\.)?helper$/;
const kLinkedNames = ["objects", "refs", "packed-refs", "shallow", "reftable"];

const escape = (value) => value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');

const configText = (entries) =>
  entries
    .map(({ key, value }) => {
      const first = key.indexOf(".");
      const last = key.lastIndexOf(".");
      const subsection = last > first ? ' "' + escape(key.slice(first + 1, last)) + '"' : "";
      return "[" + key.slice(0, first) + subsection + "]\n\t" + key.slice(last + 1) + ' = "' + escape(value).replace(/\n/g, "\\n").replace(/\t/g, "\\t") + '"\n';
    })
    .join("");

const parseConfigList = (stdout) =>
  String(stdout || "")
    .split("\0")
    .filter(Boolean)
    .map((entry) => {
      const at = entry.indexOf("\n");
      return at < 0 ? { key: entry, value: "true" } : { key: entry.slice(0, at), value: entry.slice(at + 1) };
    });

const isCopied = ({ key }) => kCopiedKeys.some((pattern) => pattern.test(key.toLowerCase()));
const isHelper = ({ key }) => kHelperKey.test(key.toLowerCase());

const resolveGitDirs = (checkoutPath, fsModule) => {
  const read = (file) => readRegularFileBounded(file, { fsModule, maxBytes: kMaxFileBytes });
  let gitDir = path.join(checkoutPath, ".git");
  if (!fsModule.statSync(gitDir).isDirectory()) {
    const pointer = /^gitdir: (.+)$/m.exec(read(gitDir));
    if (!pointer) throw new Error("not a git checkout");
    gitDir = path.resolve(checkoutPath, pointer[1].trim());
  }
  let commonDir = gitDir;
  try {
    commonDir = path.resolve(gitDir, read(path.join(gitDir, "commondir")).trim());
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  return { gitDir, commonDir, read };
};

// { settings, helpers, open({ entries }) }. settings are the copied ones;
// helpers are the credential helpers the checkout names, as text to look at,
// never to run. open() makes a view and returns { gitDir, close }.
// parseConfig(text) runs git config --file - on the text.
const readGitFolder = async ({ checkoutPath, parseConfig, fsModule = fs }) => {
  const { gitDir, commonDir, read } = resolveGitDirs(checkoutPath, fsModule);
  const head = read(path.join(gitDir, "HEAD"));
  const entries = parseConfigList(await parseConfig(read(path.join(commonDir, "config"))));
  const open = ({ entries: viewEntries }) => {
    const view = fsModule.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-git-view-"));
    const close = () => fsModule.rmSync(view, { recursive: true, force: true });
    try {
      fsModule.writeFileSync(path.join(view, "HEAD"), head, { mode: 0o600 });
      fsModule.writeFileSync(path.join(view, "config"), configText(viewEntries), { mode: 0o600 });
      const link = (from, name) => {
        if (fsModule.existsSync(path.join(from, name))) fsModule.symlinkSync(path.join(from, name), path.join(view, name));
      };
      for (const name of kLinkedNames) link(commonDir, name);
      link(gitDir, "index");
      fsModule.mkdirSync(path.join(view, "info"));
      link(commonDir, path.join("info", "exclude"));
    } catch (error) {
      close();
      throw error;
    }
    return { gitDir: view, close };
  };
  return { settings: entries.filter(isCopied), helpers: entries.filter(isHelper), open };
};

module.exports = { readGitFolder };
