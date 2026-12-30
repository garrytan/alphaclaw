const {
  isEarlyExitCliCommand,
  isJsonCliInvocation,
  kJsonCliVerbs,
} = require("../../lib/boot-cli-verbs");

// The predicate decides whether bin/alphaclaw.js binds the boot placeholder
// web server: a false negative binds a placeholder that fights the live
// server for the port; a false positive leaves the port silently closed
// during boot. Shapes below mirror the bin's dispatch sites exactly
// (command = commandArgs[0], commandScope = [1], commandAction = [2]).
describe("boot-cli-verbs isEarlyExitCliCommand", () => {
  const kEarlyExitShapes = [
    { command: "git-sync" },
    { command: "admin" },
    { command: "admin", commandScope: "manifest" },
    // `alphaclaw diagnose [--json]` (#76 A9): commandArgs[1] is the flag.
    { command: "diagnose" },
    { command: "diagnose", commandScope: "--json" },
    { command: "guest-notes", commandScope: "sweep" },
    { command: "bobochang", commandScope: "canary" },
    { command: "transcript-delta" },
    { command: "transcript-delta", commandScope: "--json" },
    { command: "doctor", commandScope: "finding", commandAction: "complete" },
    { command: "telegram", commandScope: "topic", commandAction: "add" },
    { command: "telegram", commandScope: "topic", commandAction: "create" },
    { command: "telegram", commandScope: "topics", commandAction: "list" },
  ];

  it.each(kEarlyExitShapes)("early-exits %o", (shape) => {
    expect(isEarlyExitCliCommand(shape)).toBe(true);
  });

  const kServerBootShapes = [
    { command: "start" },
    {}, // no args → the bin prints help, but the predicate must not early-exit
    { command: undefined },
    { command: "frobnicate" },
    // Partial/wrong sub-verbs of the early-exit families stay server-boot:
    // the bin falls through their dispatch sites without exiting.
    { command: "doctor" },
    { command: "doctor", commandScope: "finding" },
    { command: "doctor", commandScope: "finding", commandAction: "reopen" },
    { command: "telegram" },
    { command: "telegram", commandScope: "topic" },
    { command: "telegram", commandScope: "topic", commandAction: "remove" },
    { command: "telegram", commandScope: "topics" },
    { command: "telegram", commandScope: "topics", commandAction: "prune" },
  ];

  it.each(kServerBootShapes)("does NOT early-exit %o", (shape) => {
    expect(isEarlyExitCliCommand(shape)).toBe(false);
  });

  it("tolerates being called with no argument at all", () => {
    expect(isEarlyExitCliCommand()).toBe(false);
  });
});

// Under --json the bin sends every console.log line to stderr, so a false
// positive hides a verb's human output and a false negative puts boot lines
// in front of the JSON document (ALPH-39).
describe("boot-cli-verbs isJsonCliInvocation", () => {
  it.each([
    [["git-sync", "--json", "-m", "x"]],
    [["git-sync", "-m", "x", "--json"]],
    [["diagnose", "--json"]],
    [["telegram", "topics", "list", "--group", "-100", "--json"]],
    [["admin", "GET", "/api/status", "--json"]],
    [["admin", "manifest", "--json"]],
    [["guest-notes", "sweep", "--apply", "--json"]],
    [["relay", "names", "--json"]],
    [["bobochang", "canary", "--json"]],
    [["bobochang", "canary", "--release-sha", "abc123", "--json"]],
    [["transcript-delta", "--json"]],
    [["transcript-delta", "--channel", "telegram", "--json"]],
  ])("is a JSON invocation: %j", (commandArgs) => {
    expect(isJsonCliInvocation(commandArgs)).toBe(true);
  });

  it.each([
    [["git-sync", "-m", "--json"]],
    [["git-sync", "--message", "--json", "--file", "--json"]],
    [["git-sync", "-m", "x"]],
    [["diagnose"]],
    [["telegram", "topics", "list"]],
    [["telegram", "topic", "add", "--json"]],
    [["admin", "GET", "/api/status"]],
    [["bobochang", "canary", "--release-sha", "--json"]],
    [["transcript-delta", "--channel", "--json"]],
    [["start", "--json"]],
    [[]],
  ])("is not a JSON invocation: %j", (commandArgs) => {
    expect(isJsonCliInvocation(commandArgs)).toBe(false);
  });

  it("lists only early-exit verbs", () => {
    for (const { verb } of kJsonCliVerbs) {
      const [command, commandScope, commandAction] = verb;
      expect(isEarlyExitCliCommand({ command, commandScope, commandAction })).toBe(true);
    }
  });
});
