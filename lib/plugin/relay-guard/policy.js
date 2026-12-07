const fs = require("fs");
const path = require("path");
const { resolveRelayTrust } = require("./trust");
const { openReadOnlySqlite } = require("./sqlite");
const { kToolNames: kGoogleWorkspaceTools, isGoogleWorkspaceTool } = require("../google-workspace/catalog");
const { kAutomationReadActions, kAutomationWriteActions } = require("./confirm");

// The relay guard's policy, kept apart from the plugin entry so it can be
// tested without OpenClaw. A relay call is one OpenClaw runs for a relay
// peer: session key agent:<id>:relay-<peer>, or the bridge's run id
// relay-<message id> (bridge.js relayRunId).
//
// Two tiers (GST-1982), decided by trust.js from the bridge's row:
//
//   peer      messaging-only. The agent answers from the conversation and
//             may use only session_status (its own session, never with a
//             model change, since the model param patches the session) and
//             agents_list. Every other tool is refused, and so is any tool
//             this list does not name, including tools a later OpenClaw adds.
//   delegate  a Capy thread whose relay agent the operator listed in
//             ALPHACLAW_RELAY_DELEGATE_AGENTS. It works as the owner's hands:
//             the named file, web and memory tools below, plus the
//             operator's ALPHACLAW_RELAY_DELEGATE_TOOLS, and the shell only
//             when it is the owner's own thread (GST-2661). It never gets the
//             tools that reach other people, spawn sessions this guard cannot
//             follow, schedule work, or change the gateway, plugins or
//             secrets. The one exception: a message that carries the owner's
//             approval lets that run send with the message tool, only to the
//             targets the approval names, once per target.
//
// The delegate tier is owner-equivalent on the box (its file tools, and the
// owner's own thread's exec, run as the gateway's user), so its withheld
// list is friction, not a wall; the gates are the operator's delegate list
// and a revoke that aborts the running turn.
//
// No path tool is offered to peers (read, ls, glob, grep were removed in
// ALPH-71 PR 1 after four review rounds). A guard that admits a path has to
// resolve it exactly as OpenClaw will, and OpenClaw kept choosing differently
// after the hook: file:// and media:// references, ".." through a symlink,
// filename repairs, a look-alike file when the exact name is missing, a run
// cwd from agents.entries, and sandbox.workspaceDir as the coding root. Do not
// add a path tool back for peers without a fresh adversarial table against the
// pinned OpenClaw's tools; the last one is in commit 1de9cd52
// (tests/server/relay-guard-plugin.test.js, tests/live/relay-guard.e2e.test.js)
// and docs/designs/agent-relay.md records why it was not enough. Delegates
// get paths without a path guard because they are owner-equivalent.
const kRelayAllowedTools = Object.freeze(["session_status", "agents_list"]);
// Names from OpenClaw 2026.10.9's core tool catalog, plus the memory
// plugin's two tools. tests/server/relay-delegate.test.js fails when a
// core name here is missing from the pinned catalog.
const kDelegateCoreTools = Object.freeze([
  "read",
  "write",
  "edit",
  "ls",
  "apply_patch",
  "view_image",
  "pdf",
  "web_search",
  "web_fetch",
  "session_status",
  "agents_list",
]);
// OpenClaw's deferred-tool catalog: the wrapper calls are allowed because
// the tool each one reaches runs through this hook again under its own name
// (tool-search: wrapToolWithBeforeToolCallHook on every catalog entry).
// OpenClaw 2026.11.2 calls the dispatcher dispatch_action (#169552);
// tool_call is its 2026.10.9 name, kept for a rollback to that pin.
// The tools that run a program as the gateway's user (GST-2661): only the
// owner's own thread (attested or pinned, decided per call from bridge.db
// and remote.db) gets them. A program the gateway's user runs can start a
// turn in any session (openclaw agent, cron add, gateway call agent, a
// script that opens the gateway socket with the token it reads from the
// config), and that turn is not a relay session, so this guard never sees
// it. It can also rewrite the files that load this guard. Matching the
// command text cannot close that (quoting, exec env, a script written by one
// call and run by another, GST-2656), and a scoped gateway credential cannot
// either, since the program can read the full one. So no other delegate
// runs programs at all, whatever ALPHACLAW_RELAY_DELEGATE_TOOLS says.
const kOwnerThreadExecTools = Object.freeze(["exec", "process"]);
// structured_output left the core catalog in OpenClaw 2026.11.5; kept for a
// deployment that holds 2026.11.4.
const kDelegateRetiredCoreTools = Object.freeze(["structured_output"]);
const kDelegateCatalogTools = Object.freeze(["tool_search", "tool_describe", "dispatch_action", "tool_call"]);
const kDelegatePluginTools = Object.freeze(["memory_search", "memory_get"]);
const kDelegateAllowedTools = Object.freeze([
  ...kDelegateCoreTools,
  ...kDelegateRetiredCoreTools,
  ...kDelegateCatalogTools,
  ...kDelegatePluginTools,
]);

// Never available to a delegate, whatever ALPHACLAW_RELAY_DELEGATE_TOOLS
// says: the tools that reach other people, start or steer other sessions,
// schedule work, or change the gateway, plugins, secrets or the owner's
// instructions, the paid media tools that read reference files from disk
// (image_generate, which the owner's own thread alone gets, video_generate
// and music_generate), sessions_list (every session the agent can see, with
// up to 20 recent messages each; the owner's own thread alone gets it), and
// the relay's own MCP server. The message tool is reached only through an
// approval (decideApprovedSend).
const kDelegateNeverTools = Object.freeze([
  "message",
  "conversations_send",
  "conversations_turn",
  "conversations_list",
  "sessions_send",
  "sessions_spawn",
  "sessions_yield",
  "subagents",
  "cron",
  "gateway",
  "plugins",
  "secrets",
  "ask_user",
  "nodes",
  "computer",
  "screen",
  "terminal",
  "portal",
  "mobile_ui",
  "openclaw",
  "intent",
  "personal_instructions",
  "browser",
  "skill_workshop",
  "github_publish",
  "image_generate",
  "video_generate",
  "music_generate",
  "sessions_list",
]);
const kRelayMcpPrefix = "relay__";
const kOwnerBrainServer = "gbrain_owner";
const kOwnerBrainMcpPrefix = kOwnerBrainServer + "__";
const kGbrainIoServer = "gbrain_io";
const kGbrainIoMcpPrefix = kGbrainIoServer + "__";
// Any server whose name starts with gbrain_owner or gbrain_io (OpenClaw renames a case-insensitive duplicate to
// gbrain_owner-2) is never opened by the operator's delegate tool list.
const isNeverTool = (name) =>
  kDelegateNeverTools.includes(name) ||
  name.startsWith(kRelayMcpPrefix) ||
  name.startsWith("conversations_") ||
  name.startsWith(kOwnerBrainServer) ||
  name.startsWith(kGbrainIoServer) ||
  isGoogleWorkspaceTool(name);
// ALPHACLAW_RELAY_DELEGATE_TOOLS entries: exact names, or one MCP server's
// tools as "<server>__*". A shorter prefix ("m*", "s*") is not honoured: it
// would reach core tools by accident.
const kServerPrefixPattern = /^[a-z0-9][a-z0-9_-]{0,60}__\*$/;
const operatorAllows = (delegateTools, name) =>
  !isNeverTool(name) &&
  Array.isArray(delegateTools) &&
  delegateTools.some((entry) => (entry.endsWith("*") ? kServerPrefixPattern.test(entry) && name.startsWith(entry.slice(0, -1)) : entry === name));
const kApprovedSendActions = Object.freeze(["send", "reply", "sendattachment"]);
const kRelaySessionPattern = /^agent:[^:]+:relay-/i;
const kRelayRunPrefix = "relay-";
const kActiveRelayStates = ["dispatched", "completing", "reconciling"];

// "relay": a relay peer's call. "other": a session that is provably not a
// relay session. "unknown": OpenClaw passed neither a session key nor a run
// id (the tool_search catalog and plugin-tools MCP wrappers can do that).
const classifyCall = ({ sessionKey, runId } = {}) => {
  const key = typeof sessionKey === "string" ? sessionKey.trim() : "";
  const run = typeof runId === "string" ? runId.trim() : "";
  if (kRelaySessionPattern.test(key) || run.startsWith(kRelayRunPrefix)) return "relay";
  return key || run ? "other" : "unknown";
};

const decideSessionStatus = ({ params, sessionKey }) => {
  if (params?.model !== undefined && params?.model !== null) return { allow: false, reason: "changing the model is not allowed in a relay session" };
  const target = params?.sessionKey;
  if (target === undefined || target === null || target === "") return { allow: true };
  const own = typeof sessionKey === "string" ? sessionKey.trim().toLowerCase() : "";
  if (own && typeof target === "string" && target.trim().toLowerCase() === own) return { allow: true };
  return { allow: false, reason: "session_status of another session is not allowed in a relay session" };
};

// The message tool's parameters an approved send may carry. Anything else
// is refused: OpenClaw 2026.10.9 (normalizeMessageActionInput) takes the
// recipient from to, channelId, roomId or chatId when target is empty, from
// a channel plugin's own delivery aliases, and ignores targets for a send,
// so a check of target alone could approve one recipient and deliver to
// another. gatewayUrl and gatewayToken would send through another gateway,
// and accountId through another account of the channel (a second Slack
// workspace's #finance is someone else), so all three are refused.
const kApprovedSendParams = new Set([
  "action",
  "channel",
  "target",
  "message",
  "text",
  "caption",
  "replyTo",
  "silent",
  "attachments",
  "media",
  "mediaUrl",
  "mediaUrls",
  "media_urls",
  "filePath",
  "fileUrl",
  "filename",
  "mimeType",
  "contentType",
  "asDocument",
  "forceDocument",
  "gifPlayback",
  "image",
  "path",
  "buffer",
  "base64",
  "presentation",
  "interactive",
  "idempotencyKey",
  "dryRun",
  "bestEffort",
  "json",
  "timeoutMs",
]);

// An approved send: the message tool with a send action, exactly one
// string target that the approval names (exactly, or as channel:target, and
// a channel-qualified approval only on that channel), no other recipient
// field, and no recipient sent to twice in the run. Returns the matched
// recipient to spend.
const decideApprovedSend = ({ params = {}, approval, used = new Set() }) => {
  const action = String(params.action || "").trim().toLowerCase();
  if (!kApprovedSendActions.includes(action)) return { allow: false, reason: "the owner's approval covers sending only, not message action " + (action || "(none)") };
  const extra = Object.keys(params || {}).filter((key) => !kApprovedSendParams.has(key));
  if (extra.length) return { allow: false, reason: "an approved send takes one target and no " + extra.slice(0, 3).join(", ") + " field" };
  if (typeof params.target !== "string" || !params.target.trim()) return { allow: false, reason: "name the one recipient in target: the owner's approval lists who to send to" };
  // Recipient ids are opaque (a Matrix room id is case-sensitive), so they
  // are compared exactly. A listed "<channel>:<id>" also matches target <id>
  // on that channel, the channel name compared without case. Any other
  // listed string ("@lupe", Discord's "channel:123") must equal target.
  const channel = typeof params.channel === "string" ? params.channel.trim().toLowerCase() : "";
  const target = params.target.trim();
  const match = approval.targets
    .map((entry) => String(entry || "").trim())
    .filter(Boolean)
    .find((entry) => {
      if (entry === target) return true;
      const colon = entry.indexOf(":");
      return Boolean(channel) && colon > 0 && entry.slice(0, colon).toLowerCase() === channel && entry.slice(colon + 1) === target;
    });
  if (!match) return { allow: false, reason: params.target.trim().slice(0, 80) + " is not a recipient the owner's approval names" };
  if (used.has(match)) return { allow: false, reason: "the owner's approval was already used for " + params.target.trim().slice(0, 80) };
  return { allow: true, spend: [match] };
};

// A delegate reads the box's automations (PR4, GST-2090); a change to one is
// allowed here and held for the owner's confirmation (confirm.js).
const decideAutomations = ({ params }) => {
  const action = String(params?.action || "").trim().toLowerCase();
  if (kAutomationReadActions.includes(action) || kAutomationWriteActions.includes(action)) return { allow: true };
  return { allow: false, reason: "automations action " + (action.slice(0, 40) || "(none)") + " is not available to a delegate relay session" };
};

// A delegate reads its own relay conversation's sessions only: the session
// it runs in, or another lane of the same sender (agent:<id>:relay-<sender>,
// with or without :lane-<lane>), named in sessionKey. Searching without a
// sessionKey, or reaching a session by id, would read the owner's other
// chats, so both are refused.
const kLaneSuffixPattern = /^:lane-[a-z0-9][a-z0-9-]{0,40}$/;
const ownRelayBase = (sessionKey) => /^(agent:[^:]+:relay-[a-z0-9][a-z0-9-]*?)(?::lane-[a-z0-9][a-z0-9-]*)?$/.exec(String(sessionKey || "").trim().toLowerCase())?.[1] || null;
const decideOwnSessions = ({ name, params, sessionKey }) => {
  const base = ownRelayBase(sessionKey);
  const target = typeof params?.sessionKey === "string" ? params.sessionKey.trim().toLowerCase() : "";
  if (params?.sessionId !== undefined && params?.sessionId !== null && params?.sessionId !== "") {
    return { allow: false, reason: name + " by sessionId is not available to a delegate relay session; name sessionKey" };
  }
  if (!base || !target) return { allow: false, reason: name + " needs sessionKey set to this relay conversation's own session" };
  if (target === base || (target.startsWith(base) && kLaneSuffixPattern.test(target.slice(base.length)))) return { allow: true };
  return { allow: false, reason: name + " of another session is not allowed in a relay session" };
};

// The never-list tools the owner's own attested Capy thread gets (GST-2323
// PR2): the plugin entry decides ownerThread from the box's records
// (trust.js isAttestedDelegateMessage, per call) and nothing else. It sends
// with the message tool without a carried approval, schedules work (cron),
// installs and manages plugins, reads the secret store's entry list, and
// reads the gateway's config, and edits the box's learned skills
// (skill_workshop, GST-3257); a gateway restart is asked of AlphaClaw's
// restart ladder (index.js, restart.js), never run in OpenClaw. Changes to
// the relay's trust anchor stay refused in index.js (confirm.js
// classifyAnchor). The other never-list tools stay withheld.
const kOwnerThreadPluginActions = Object.freeze(["list", "inspect", "search", "install", "enable", "disable", "uninstall", "reload", "reloadandresume"]);
const kOwnerThreadGatewayReads = Object.freeze(["config.get", "config.schema.lookup"]);
// skill_workshop's actions on OpenClaw 2026.11.4: the learned (Workshop)
// skills', then the personal library's (target personal).
const kOwnerThreadSkillActions = Object.freeze([
  "list",
  "view",
  "create",
  "patch",
  "write_file",
  "remove_file",
  "archive",
  "restore",
  "read",
  "update",
  "share",
  "unshare",
  "transfer",
  "activate",
  "remove",
  "rollback",
]);
// The owner's brain, read through Wintermute's owner-bound gbrain MCP server
// (mcp.servers.gbrain_owner, GST-2476 gate B1): once pages are labelled
// private, the ordinary gbrain server no longer returns them, and the owner's
// own thread must keep reading what it reads today. Named one by one, never
// "gbrain_owner__*", so a tool that server adds later stays closed here.
const kOwnerThreadBrainTools = Object.freeze(
  [
    "query",
    "search",
    "search_exact",
    "get_page",
    "find_pages",
    "entity",
    "recall",
    "get_backlinks",
    "get_links",
    "get_timeline",
    "list_pages",
    "resolve_slugs",
    "context_pack",
    "find_experts",
    "chronicle_day",
    "chronicle_last_seen",
    "chronicle_on_this_day",
    "chronicle_since",
    "whoami",
  ].map((tool) => kOwnerBrainMcpPrefix + tool),
);
// The owner's gbrain.io account, through Wintermute's gbrain_io MCP server
// (GST-2788). Named exactly, never "gbrain_io__*".
const kOwnerThreadGbrainIoTools = Object.freeze(["shared_search", "shared_call"].map((tool) => kGbrainIoMcpPrefix + tool));
// OpenClaw's image tool, on the owner's provider keys (GST-3677). Its output
// lands in OpenClaw's media store under a sanitized file name, never at a
// path the call names; its reference images are read from disk, and
// confirm.js classifyKeyRead checks them like a read's path.
const kOwnerThreadMediaTools = Object.freeze(["image_generate"]);
// OpenClaw 2026.11.4's sessions_list (GST-4062): every session the agent can
// see (tools.sessions.visibility defaults to "all"), with each one's key,
// sender, status and token counts, and with messageLimit up to 20 of its
// latest messages. Every other delegate reads its own relay sessions only
// (decideOwnSessions), so only the owner's own thread lists them.
const kOwnerThreadSessionTools = Object.freeze(["sessions_list"]);
// The owner's Google Workspace (GST-3848), through AlphaClaw's
// google-workspace plugin and GBrain's broker. Exact names from its catalog;
// on the never list too, so ALPHACLAW_RELAY_DELEGATE_TOOLS cannot open them
// to another delegate. The plugin makes the same owner-thread check itself.
const kOwnerThreadGoogleWorkspaceTools = kGoogleWorkspaceTools;
const decideOwnerThreadTool = ({ name, rawName, params }) => {
  const action = String(params?.action || "").trim().toLowerCase();
  const shown = action.slice(0, 40) || "(none)";
  if (name.startsWith(kOwnerBrainMcpPrefix)) return kOwnerThreadBrainTools.includes(rawName) ? { allow: true } : null;
  if (name.startsWith(kGbrainIoMcpPrefix)) return kOwnerThreadGbrainIoTools.includes(rawName) ? { allow: true } : null;
  if (name === "message" || kOwnerThreadMediaTools.includes(name) || kOwnerThreadSessionTools.includes(name)) return { allow: true };
  if (kOwnerThreadGoogleWorkspaceTools.includes(name)) return { allow: true };
  if (name === "cron") return decideAutomations({ params });
  if (name === "plugins") return kOwnerThreadPluginActions.includes(action) ? { allow: true } : { allow: false, reason: "plugins action " + shown + " is not available to a relay session" };
  if (name === "skill_workshop") return kOwnerThreadSkillActions.includes(action) ? { allow: true } : { allow: false, reason: "skill_workshop action " + shown + " is not available to a relay session" };
  if (name === "secrets") return action === "list" ? { allow: true } : { allow: false, reason: "secrets " + shown + " is not available to a relay session; it may list the secret store's entries" };
  if (name === "gateway") {
    if (kOwnerThreadGatewayReads.includes(action) || action === "restart") return { allow: true };
    return { allow: false, reason: "gateway " + shown + " would restart the gateway outside AlphaClaw's restart ladder; ask for a gateway restart instead" };
  }
  return null;
};

const kBobochangKidAgentId = "bobochang-kid";
const kBobochangKidRunPrefix = "bobochang-kid-";
const kAgentSessionPrefixPattern = /^agent:([^:]+):/i;

// OpenClaw's normalizeAgentId: an id that is not valid as written is
// lowercased, runs of other characters become "-", edge dashes go, and it is
// cut to 64; nothing left means "main".
const normalizeAgentId = (value) => {
  const raw = String(value ?? "").trim();
  const lower = raw.toLowerCase();
  if (/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(raw)) return lower;
  return lower.replace(/[^a-z0-9_-]+/g, "-").replace(/^-+/, "").replace(/-+$/, "").slice(0, 64) || "main";
};

const sessionAgentId = (sessionKey) => {
  const match = kAgentSessionPrefixPattern.exec(String(sessionKey || "").trim());
  return match ? normalizeAgentId(match[1]) : "";
};

const isBobochangKidAgentId = (value) => {
  const raw = String(value ?? "").trim();
  return Boolean(raw) && normalizeAgentId(raw) === kBobochangKidAgentId;
};

const isBobochangKidSession = (sessionKey) =>
  sessionAgentId(sessionKey) === kBobochangKidAgentId;

const isBobochangKidCall = ({ sessionKey, runId, agentId, event, ctx, kidRuns } = {}) => {
  if (isBobochangKidAgentId(agentId) || isBobochangKidAgentId(ctx?.agentId) || isBobochangKidAgentId(event?.agentId)) {
    return true;
  }
  if (isBobochangKidSession(sessionKey) || isBobochangKidSession(ctx?.sessionKey) || isBobochangKidSession(event?.sessionKey)) {
    return true;
  }
  const run = String(runId || ctx?.runId || event?.runId || "").trim();
  if (!run) return false;
  if (run.toLowerCase().startsWith(kBobochangKidRunPrefix)) return true;
  return Boolean(kidRuns && typeof kidRuns.has === "function" && kidRuns.has(run));
};

// { allow: true, spend? } or { allow: false, reason }. trust is
// resolveRelayTrust's answer; anything but a delegate gets the peer policy.
// ownerThread is the plugin entry's per-call verdict for the owner's own
// attested thread. Throws only on a bug; the plugin turns a throw into a
// deny for relay calls.
const decideRelayToolCall = ({ toolName, rawToolName, params = {}, sessionKey, agentId = "", trust = null, delegateTools = [], usedTargets, ownerThread = false }) => {
  const name = String(toolName || "").trim().toLowerCase();
  if (isBobochangKidAgentId(agentId) || isBobochangKidSession(sessionKey)) {
    return {
      allow: false,
      kid: true,
      reason: (name || "tool") + " is not available to non-owner bobochang-kid sessions",
    };
  }
  if (trust?.tier === "delegate") {
    if (name === "session_status") return decideSessionStatus({ params, sessionKey });
    if (name === "automations") return decideAutomations({ params });
    if (name === "sessions_history" || name === "sessions_search") return decideOwnSessions({ name, params, sessionKey });
    if (kOwnerThreadExecTools.includes(name)) {
      return ownerThread === true ? { allow: true } : { allow: false, programs: true, reason: name + " is not available to a delegate relay session that is not your owner's own thread" };
    }
    if (!isNeverTool(name) && (kDelegateAllowedTools.includes(name) || operatorAllows(delegateTools, name))) return { allow: true };
    const owner = ownerThread === true ? decideOwnerThreadTool({ name, rawName: String(rawToolName ?? toolName ?? "").trim(), params }) : null;
    if (owner) return owner;
    if (name === "message" && trust.approval) return decideApprovedSend({ params, approval: trust.approval, used: usedTargets });
    return { allow: false, reason: name + " is not available to a delegate relay session" };
  }
  if (!kRelayAllowedTools.includes(name)) return { allow: false, reason: name + " is not available in a relay session" };
  if (name === "agents_list") return { allow: true };
  return decideSessionStatus({ params, sessionKey });
};

// OpenClaw 2026.11 Code Mode (GST-4500). With it on, a run's tools are hidden
// behind one model-visible "exec" that runs a JavaScript cell, which OpenClaw
// marks toolKind "code_mode_exec" from the tool object itself, never from the
// call's arguments; every tool the cell calls comes back through
// before_tool_call on its own, under the same relay session. "wait" resumes a
// cell that returned "waiting" and takes only its runId. On the QuickJS
// executor the cell has no filesystem, network, process, environment or module
// access, so the cell itself is admitted and each call inside it is judged.
// The Node executor runs it in node:vm, which OpenClaw documents as no
// security boundary, so there it stays an exec. The executor is read as
// OpenClaw 2026.11.11 reads it: the agent's tools.codeMode.executor, else the
// global one, else "node".
const isCodeModeCell = (event, ctx) => (event?.toolKind ?? ctx?.toolKind) === "code_mode_exec" && String(event?.toolName ?? ctx?.toolName ?? "") === "exec";

const isCodeModeWait = (toolName, params) => {
  if (String(toolName || "").toLowerCase() !== "wait" || !params || typeof params !== "object" || Array.isArray(params)) return false;
  const keys = Object.keys(params);
  return keys.length === 1 && keys[0] === "runId" && typeof params.runId === "string" && params.runId.length > 0 && params.runId.length <= 200;
};

const codeModeOptionsOf = (value) => (value && typeof value === "object" && !Array.isArray(value) ? value : {});
// agents.entries is found by its key alone (OpenClaw overwrites an entry's id
// with its key), agents.list by id.
const codeModeExecutorOf = (config, agentId) => {
  const id = String(agentId || "").trim() ? normalizeAgentId(agentId) : "";
  const entries = config?.agents?.entries;
  const list = config?.agents?.list;
  let agent = null;
  if (id && entries && typeof entries === "object" && !Array.isArray(entries)) {
    agent = Object.entries(entries).find(([key]) => normalizeAgentId(key) === id)?.[1] ?? null;
  }
  if (!agent && id && Array.isArray(list)) agent = list.find((entry) => normalizeAgentId(entry?.id) === id) ?? null;
  const executor = codeModeOptionsOf(agent?.tools?.codeMode).executor ?? codeModeOptionsOf(config?.tools?.codeMode).executor ?? "node";
  return executor === "quickjs" ? "quickjs" : "node";
};

// Whether the bridge has a relay run in flight (relay/bridge.db, read-only).
// No database means no relay on this box.
const relayRunActive = ({ rootDir, fsModule = fs }) => {
  const dbPath = path.join(rootDir, "relay", "bridge.db");
  if (!fsModule.existsSync(dbPath)) return false;
  const db = openReadOnlySqlite(dbPath);
  try {
    const placeholders = kActiveRelayStates.map(() => "?").join(", ");
    return Boolean(db.prepare("SELECT 1 AS active FROM relay_messages WHERE state IN (" + placeholders + ") LIMIT 1").get(...kActiveRelayStates));
  } finally {
    db.close();
  }
};

module.exports = {
  kAutomationReadActions,
  kAutomationWriteActions,
  kRelayAllowedTools,
  kDelegateCoreTools,
  kDelegateCatalogTools,
  kDelegateAllowedTools,
  kDelegateNeverTools,
  kOwnerThreadExecTools,
  kOwnerThreadPluginActions,
  kOwnerThreadSkillActions,
  kOwnerThreadBrainTools,
  kOwnerThreadGbrainIoTools,
  kOwnerThreadMediaTools,
  kOwnerThreadSessionTools,
  kOwnerThreadGoogleWorkspaceTools,
  kBobochangKidAgentId,
  kBobochangKidRunPrefix,
  normalizeAgentId,
  sessionAgentId,
  isBobochangKidAgentId,
  isBobochangKidSession,
  isBobochangKidCall,
  classifyCall,
  codeModeExecutorOf,
  isCodeModeCell,
  isCodeModeWait,
  decideRelayToolCall,
  decideApprovedSend,
  relayRunActive,
  resolveTrust: resolveRelayTrust,
};
