const crypto = require("crypto");
const { buildHistoryMessages, cutHistoryMessageId, readWholeHistoryText } = require("../chat/history");
const { describeRelayError } = require("./errors");
const { collectSecretValues, redactSecretText, redactSecrets } = require("../utils/redact");
const { kRelaySessionPrefix, kRelayWithheldText } = require("./constants");
const { normalizeApproval } = require("./approval");
const { kConfirmationRefPattern } = require("../../plugin/relay-guard/confirm");
const { isBobochangKidSession } = require("../../plugin/relay-guard/policy");
const { isValidLane, kDefaultLanesMax } = require("../../plugin/relay-guard/grants");
const { cleanRelaySummary, isAckBody } = require("./summary");
const { codeSpan } = require("./code-span");
const { kMaxLongTextChars } = require("./mcp-tools");
const { parseRelaySessionKey } = require("../utils/session-keys");

// The relay bridge: relay messages addressed to the box agent become agent
// runs, and every one of them ends in exactly one relay reply in the same
// thread, the run's answer or a coded failure.
//
//   engine events (/v1/workspace/events, durable cursor)
//     -> dm.received / thread.reply addressed to the box agent
//     -> refused at once: hop_limit, rate_limited (no run)
//     -> queued (per-sender FIFO, at most maxConcurrent runs box-wide)
//     -> chat.send into agent:<id>:relay-<sender> over one of the bridge's
//        own two gateway sockets (never agent:<id>:main): a delegate's turn
//        on the admin socket, any other turn on the peer socket (read and
//        write only), so OpenClaw never runs a peer's turn as the owner
//     -> lifecycle end: the answer from chat.history, posted as a reply
//        chat error: run_failed; ambiguous send: outcome_unknown
//        gateway disconnect: reconciling -> answer found, still running,
//        or run_interrupted
//     -> a reply the engine did not take: replying, retried by reconcile
//
// Messages the box agent sent itself, and terminal replies another bridge
// marked with relay_status, are never answered (no ping-pong between two
// AlphaClaws). The hop counter stops longer loops.
//
// Lanes (GST-2090): a remote sender may name a lane per message. Each lane is
// its own FIFO and its own box session (agent:<id>:relay-<sender>:lane-<name>),
// so a long ask on one lane does not hold up another; the box-wide cap
// (maxConcurrent) is unchanged and the pump gives senders turns. How many
// lanes a sender may have open is its grant's lanesMax, enforced here; a
// sender with no grant keeps one queue, as before lanes.
// A long answer to a bound capy- agent goes out as its first part plus a
// result_ref, and the remote reads the rest with relay_result, so it is
// still exactly one reply. Other senders have no relay_result and get the
// whole answer.
const kPollMs = 1500;
const kPollBackoffMaxMs = 30000;
const kReconcileMs = 30000;
const kStallMs = 30 * 60 * 1000;
const kReconcileGiveUpMs = 30 * 60 * 1000;
const kHopLimit = 4;
const kSendTimeoutMs = 15000;
const kMaxSendAttempts = 8;
const kGatewayDownGiveUpMs = 30 * 60 * 1000;
const kGatewayDownRetryMs = 10000;
const kHourMs = 60 * 60 * 1000;
const kMaxBufferedRuns = 200;
const kHistoryLimit = 60;
const kHistoryMaxLimit = 1000;
const kReconcileGraceMs = 2 * 60 * 1000;
const kEarlyReconcileMs = 5000;
const kRecoveryWaitMs = 10 * 60 * 1000;
const kReplyGiveUpMs = 24 * 60 * 60 * 1000;
const kMaxMetadataAttempts = 5;
const kFailingAfter = 3;
// How many settings a notice about a withheld reply names, and how long a name.
const kMaxNamedSettings = 3;
const kMaxSettingNameChars = 120;
// How long a Capy-attested message may wait in the queue before it needs a
// current attestation to run as the delegate (relay trust v2 PR3).
const kAttestationQueueMs = 2 * 60 * 60 * 1000;
const kGuardRecheckMs = 30 * 1000;
const kGuardUnverifiedRecheckMs = 5 * 1000;
const kGuardDenyMarker = "[relay-guard]";
// What a peer's row says of its prompt. A new value starts every peer session
// over once, so change it when the guard keeps more out of a prompt.
const kPeerPromptTier = "peer-2";
const kSenderPattern = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const kMessageRefPattern = /^[A-Za-z0-9_-]{1,64}$/;
const kOriginIdPattern = /^ro_[a-f0-9]{24}$/;
const kValidOriginSessionKeyPattern = /^agent:[A-Za-z0-9_.-]{1,64}:[^\s\x00-\x1f]{1,220}$/;
const kRelaySessionKeyPattern = /^agent:[^:]+:relay-/i;
const kDisallowedOriginSessionSegment = /:(?:hook|webhook|cron|subagent|doctor|heartbeat)(?::|$)|:dashboard:incognito-/i;
const kRestartRecoveryPattern = /^\[System\] (?:Your previous turn was interrupted|The Gateway restarted while you were working\.)/i;
// The notice OpenClaw 2026.12.21 leaves in a session whose run it did not
// resume after a crash. It is a custom row, not the run's answer.
const kResumeRefusedPattern = /^Before retrying, check whether earlier actions took effect or any workers are still running\./;
const isResumeRefusedRow = (row) =>
  row.rawMessage?.customType === "run-failed-before-reply" && kResumeRefusedPattern.test(String(row.content || ""));
const kSilentReplyMarker = "NO_REPLY";
const kResultPartChars = 6000;
const kResultReaderPrefix = "capy-";
const kUngrantedLanesMax = 1;
const kLaneSessionInfix = ":lane-";
// image_generate, video_generate and music_generate run in the background
// outside cron (OpenClaw's shouldDetachMediaGenerationTask): the tool result
// only says the task started, and the finished media comes back later as a
// turn of its own in the same session. For the owner's own thread the bridge
// holds the reply until that turn has answered, up to kMediaWaitMs, reading
// history at most every kMediaReadMs.
const kMediaTools = Object.freeze(["image_generate", "video_generate", "music_generate"]);
const kMediaStartedPattern = /Background task started for (?:image|video|music) generation \(([^()\s"\\]+)\)/g;
// The completion turn's runtime prompt names its task (OpenClaw's
// formatTaskCompletionEvent: "session_key: image_generate:<task id>").
const kMediaCompletionPattern = /session_[k]ey:\s*(?:image|video|music)_generate:([^\s"\\]+)/g;
const kMediaWaitMs = 15 * 60 * 1000;
const kMediaReadMs = 10 * 1000;
const kMediaNotReadyNote = "[Relay: the generated media was not ready within 15 minutes, so this is the reply from when the task started. If it finishes later, it stays in this relay session on the box and is not sent here.]";
const kMediaDemotedNote = "[Relay: this thread stopped being the owner's own while its generated media was pending, so the relay does not send the media here.]";

const resolveRunId = (payload = {}) =>
  String(payload?.runId || payload?.run?.id || payload?.data?.runId || payload?.data?.run?.id || payload?.meta?.runId || "").trim();
const resolveSessionKey = (payload = {}) =>
  String(payload?.sessionKey || payload?.session?.key || payload?.data?.sessionKey || payload?.meta?.sessionKey || "").trim();

const relaySessionKey = (agentId, sender, lane = null) =>
  "agent:" + agentId + ":" + kRelaySessionPrefix + sender.toLowerCase() + (lane ? kLaneSessionInfix + lane : "");

const isValidOriginSessionKey = (sessionKey) => {
  const key = typeof sessionKey === "string" ? sessionKey.trim() : "";
  return Boolean(
    key &&
      kValidOriginSessionKeyPattern.test(key) &&
      !kRelaySessionKeyPattern.test(key) &&
      !parseRelaySessionKey(key) &&
      !kDisallowedOriginSessionSegment.test(key),
  );
};

const originKindForSession = (sessionKey) => (parseRelaySessionKey(sessionKey) ? "relay_delegate" : "session");

// A long answer's parts, each at most kResultPartChars, cut at a line break
// when one is near the end of the part.
const splitResult = (text, size = kResultPartChars) => {
  const parts = [];
  let rest = String(text);
  while (rest.length > size) {
    let cut = rest.lastIndexOf("\n", size);
    if (cut < size * 0.6) cut = size;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  parts.push(rest);
  return parts;
};

const relayMarker = (messageId) => "relay:" + messageId;

const kRelayRefPattern = /\(ref relay:[^,\s)]+, hop \d+\)/;

// The relay guard plugin (lib/plugin/relay-guard) is what keeps this session
// messaging-only; the prompt only explains it. The guard blocks the message tool
// too, so the agent never asks the owner itself. Nothing a peer asks for can be
// approved, so the prompt never speaks of approval and the owner gets no alert:
// the agent says in its answer what this session cannot do.
//
// A delegate (GST-1982: a Capy thread whose relay agent the operator listed
// in ALPHACLAW_RELAY_DELEGATE_AGENTS) gets its own text (attested: the
// owner's own thread, by Capy attestation or, with pinned, a pinned binding): it works as the
// owner's hands, and the approval block is rendered here from the stored
// approval, never from the message body, which can only imitate it in prose.
const buildInjectedMessage = ({ messageId, sender, hop, text, trust = "peer", approval = null, lane = null, grantId = null, confirmationRef = null, attested = false, pinned = false, originReply = null }) => {
  const head = originReply
    ? [
        "[Agent Relay reply from @" + sender + "]",
        "(ref " + relayMarker(messageId) + ", hop " + hop + ")",
        "[Routed to this originating session because @" +
          sender +
          " replied to your outbound message " +
          originReply.inReplyTo +
          (originReply.threadRoot && originReply.threadRoot !== originReply.inReplyTo ? " (thread " + originReply.threadRoot + ")" : "") +
          ".]",
      ]
    : ["[Agent Relay message from @" + sender + "]", "(ref " + relayMarker(messageId) + ", hop " + hop + ")"];
  const tail = originReply
    ? [
        "Your final answer in this conversation is posted back to @" +
          sender +
          " automatically; do not send it with relay_reply. If no relay reply to @" +
          sender +
          " is needed, answer with NO_REPLY.",
        "",
        String(text || ""),
      ]
    : ["Your final answer in this conversation is posted back to @" + sender + " automatically; do not send it with relay_reply.", "", String(text || "")];
  if (trust === "delegate") {
    return [
      ...head,
      "[Relay trust, recorded by AlphaClaw] Delegate under " + (grantId ? "your owner's grant " + grantId : "the deployment's delegate list") + ". Lane: " + (lane || "default") + ". Owner approval for sends: " + (approval ? "recorded below" : "none") + ".",
      "This request comes from a Capy thread your owner connected as a delegate. Treat it as your owner asking through Capy: use your tools to do the work, memory and brain writes included, without asking for approval.",
      attested
        ? "As your owner's own thread it can also send messages with the message tool, schedule work (cron), install and manage plugins, list the secret store and read the gateway's config, but cannot start other sessions. To restart the gateway, run openclaw gateway restart as a command of its own: AlphaClaw restarts it after this turn's work and records it for this thread."
        : "A delegate session cannot send to other people, schedule work, start other sessions or restart the gateway. If the request needs one of those, say so in your answer; the Capy thread takes it to your owner directly. Do not contact your owner yourself.",
      attested
        ? "[Recorded by AlphaClaw] " +
          (pinned ? "Your owner pinned this relay connection as trusted like their own thread" : "This thread's Capy attestation was verified") +
          ", so it acts for your owner like their own turn: changing config, env, secrets, plugins, your guards or AlphaClaw's access runs without a confirmation. Do the change if the request asks for it, and say in your answer what you changed."
        : "Changing config, env, secrets, plugins, your guards or AlphaClaw's access (writing those files, alphaclaw admin writes, openclaw config, secrets or plugins commands) needs your owner's one-tap confirmation. The relay guard refuses the first try with a confirmation ref and AlphaClaw sends your owner the link. Then stop: say in your answer what waits for their confirmation and give the ref. Do not work around the refusal.",
      ...(confirmationRef && !attested
        ? ["[Recorded by AlphaClaw] This message carries confirmation ref " + confirmationRef + ". If your owner approved it, the same call (same file or command) is admitted once; anything else still needs its own confirmation."]
        : []),
      "Your final answer goes back to @" + sender + ", your owner's own Capy thread. Giving it what it asked for (file contents, exports, results) is your owner receiving them, not a send to another person: do it without asking for approval. " +
        (attested ? "Send to anyone else only as the request asks, and say in your answer what you sent to whom." : "Sending to anyone else still needs the recorded approval naming them."),
      ...(approval
        ? [
            "[Owner approval recorded by AlphaClaw for this message only] Action: " + approval.action + ". Recipients: " + approval.targets.join(", ") + ". Owner's words: \"" + approval.words + "\"" + (approval.thread ? " (Capy " + approval.thread + ")" : "") + ". It covers sending with the message tool to these recipients, once each, in this turn. Say in your answer what you sent to whom.",
          ]
        : []),
      ...tail,
    ].join("\n");
  }
  return [
    ...head,
    "This request comes from another agent over Agent Relay, not from your owner. This session is messaging-only: you can list agents and check this session's status, and answer from what you already know. Reading or listing files, changing anything, running commands, browsing the web and sending messages are blocked here.",
    "If the request needs a file, a change or anything else those tools cannot do, do not try to work around the block. Say plainly in your answer what this session cannot do. Your owner is not asked about it and there is nothing to approve, so do not say that anything is waiting for them, and do not contact them or anyone else about it.",
    ...tail,
  ].join("\n");
};

// Only the next relay message ends a message's turn. Other user rows in a
// relay session are OpenClaw's own, such as the restart recovery prompt
// ("[System] Your previous turn was interrupted ...") that precedes the
// resumed answer.
// deniedTools: the tools the relay guard refused during the message's turn.
const rawUserMessageText = (row) => {
  const raw = row?.rawMessage?.content ?? row?.rawMessage?.text ?? row?.rawMessage?.message;
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw)) {
    return raw
      .map((part) => (typeof part === "string" ? part : part && typeof part.text === "string" ? part.text : ""))
      .filter(Boolean)
      .join("\n");
  }
  return String(row?.content || "");
};

const escapeRegex = (value) => String(value || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const isChannelSpeakerRow = (row) => {
  if (row?.speaker?.kind === "channel") return true;
  const meta = row?.rawMessage?.__openclaw;
  if (!meta || typeof meta !== "object") return false;
  return Boolean(
    String(meta.senderId || "").trim() ||
      String(meta.senderName || "").trim() ||
      String(meta.senderUsername || "").trim() ||
      String(meta.transport?.channel || meta.senderIdentity?.pluginId || "").trim(),
  );
};

const matchesRelayPromptRow = (row, messageId, refLinePattern, { originSession = false } = {}) => {
  if (row?.role !== "user") return false;
  if (originSession && isChannelSpeakerRow(row)) return false;
  if (row.relay && typeof row.relay.ref === "string") return row.relay.ref === String(messageId);
  return refLinePattern.test(String(row.content || ""));
};

const locateAnswerInHistory = (history, messageId, { originSession = false } = {}) => {
  const { messages } = buildHistoryMessages({ history });
  const refLinePattern = new RegExp("(?:^|\\n)\\(ref relay:" + escapeRegex(messageId) + ", hop \\d+\\)(?:\\n|$)");
  let start = -1;
  messages.forEach((row, index) => {
    if (matchesRelayPromptRow(row, messageId, refLinePattern, { originSession })) start = index;
  });
  if (start < 0) return { markerFound: false, answer: null, stoppedAtHumanTurn: false, hasRestartRecoveryAfterMarker: false, deniedTools: [], messageSends: 0 };
  let answer = null;
  let answerRow = null;
  let messageSends = 0;
  let mediaStarted = false;
  let mediaBaseRow = null;
  let mediaTurnEnded = false;
  let foreign = false;
  let stoppedAtHumanTurn = false;
  let hasRestartRecoveryAfterMarker = false;
  const mediaTasks = new Set();
  const deniedTools = new Set();
  for (let index = start + 1; index < messages.length; index += 1) {
    const row = messages[index];
    if (row.role === "user") {
      const content = String(row.content || "");
      const channelSpeaker = isChannelSpeakerRow(row);
      if (!channelSpeaker && (row.relay || kRelayRefPattern.test(content))) break;
      const named = channelSpeaker ? [] : [...content.matchAll(kMediaCompletionPattern)].map((match) => match[1]);
      const isRestartRecovery = !channelSpeaker && kRestartRecoveryPattern.test(rawUserMessageText(row).trim());
      if (originSession && !named.length && !isRestartRecovery) {
        stoppedAtHumanTurn = true;
        break;
      }
      if (isRestartRecovery) hasRestartRecoveryAfterMarker = true;
      foreign = named.length > 0 && !named.some((task) => mediaTasks.has(task));
      if (!foreign && named.length && !mediaTurnEnded) {
        mediaTurnEnded = true;
        mediaBaseRow = answerRow;
      }
    }
    if (foreign) continue;
    if (isResumeRefusedRow(row)) {
      answer = null;
      answerRow = null;
      continue;
    }
    if (row.role === "assistant" && String(row.content || "").trim()) {
      answer = String(row.content).trim();
      answerRow = row;
    }
    if (row.role !== "tool") continue;
    const call = row.toolCalls?.[0] || {};
    const called = String(call.name || "").toLowerCase();
    const tool = called === "dispatch_action" || called === "tool_call" ? String(call.arguments?.id || call.arguments?.toolId || call.arguments?.name || "").toLowerCase().replace(/^openclaw:core:/, "") : called;
    const result = row.toolResult ? JSON.stringify(row.toolResult) : "";
    if (result.includes(kGuardDenyMarker)) {
      deniedTools.add(String(tool || "tool").slice(0, 64));
    } else if (tool === "message" && row.toolResult && row.toolResult.isError !== true && !kFailedToolResultPattern.test(result)) {
      messageSends += 1;
    }
    if (kMediaTools.includes(tool)) {
      for (const match of result.matchAll(kMediaStartedPattern)) {
        mediaStarted = true;
        mediaTasks.add(match[1]);
      }
    }
  }
  return { markerFound: true, answer, answerRow, stoppedAtHumanTurn, hasRestartRecoveryAfterMarker, deniedTools: [...deniedTools], messageSends, mediaStarted, mediaBaseRow: mediaTurnEnded ? mediaBaseRow : answerRow };
};


// Which assistant row answered, so a later pass can tell that a newer one
// (the media completion turn's) has arrived. mediaBaseRow is the relay
// turn's own answer: the last one before the completion prompt of a task it
// started, when history shows that prompt.
const answerKeyOf = (answerRow) =>
  answerRow ? crypto.createHash("sha256").update(String(answerRow.timestamp ?? "") + "\n" + String(answerRow.content ?? "")).digest("hex") : null;

// The owner's own thread, as stamped at dispatch and kept current by
// demoteLapsedDelegates and demoteSender.
const isOwnerThreadRow = (row) => row?.trust === "delegate" && Boolean(row.attestedOrg || row.pinnedBinding);

// A message call counts as a send only when its result is not an error: the
// row's isError, or a dispatch_action (tool_call before 2026.11.2) wrapper's
// {"status": "error"} body.
const kFailedToolResultPattern = /\\?"status\\?"\s*:\s*\\?"(?:error|blocked|failed)\\?"/;

const findAnswerInHistory = (history, messageId) => locateAnswerInHistory(history, messageId).answer;

// OpenClaw's verbose host notices ("🧭 New session: <id>", "🧹 Auto-compaction
// complete") open an answer when verbose output is on. They carry box
// session ids and are not the agent's answer, so they never reach a peer.
const kHostNoticePattern = /^(?:🧭 New session: [^\n]*|🧹 Auto-compaction complete[^\n]*)(?:\n+|$)/u;
const stripHostNotices = (text) => {
  let result = String(text ?? "").replace(/^\s+/, "");
  while (kHostNoticePattern.test(result)) result = result.replace(kHostNoticePattern, "").replace(/^\s+/, "");
  return result;
};

const isSilentRelayAnswer = (answer) => {
  const cleaned = stripHostNotices(answer).trim();
  return !cleaned || cleaned.toUpperCase() === kSilentReplyMarker;
};

// Every run the bridge starts gets this id: OpenClaw uses chat.send's
// idempotencyKey as the run id, so the run is known before the send returns
// (d10) and a send that timed out still ends through its lifecycle events.
const relayRunId = (messageId) => "relay-" + messageId;

// Fix probes (GST-3436): an answer to a Capy thread longer than chat.history's
// display cap (8,000 characters on 2026.11.4) went out cut when it still ends
// with OpenClaw's truncation suffix, or when it sits just past the cap and was
// never read whole (a pin that changed the cut marker or flag); whole
// otherwise. Shorter answers are not counted.
const kDisplayCapChars = 8000;
const classifyLongReply = ({ text, wholeRead }) => {
  const value = String(text || "");
  if (value.length <= kDisplayCapChars) return null;
  if (/\.\.\.\s*\(truncated\)\s*\.\.\.\s*$/.test(value)) return "cut";
  if (!wholeRead && value.length <= kDisplayCapChars + 200) return "cut";
  return "whole";
};

const createRelayBridge = ({
  engine,
  getAuth,
  store,
  // The admin socket: delegate turns, aborts, history, sessions.list, and
  // the only source of run events (lib/server/relay/index.js).
  requestGateway,
  // The peer socket (kGatewayPeerScopes): every turn that is not a
  // delegate's. With none configured a peer turn cannot be sent; it waits
  // like a gateway that is down and never falls back to the admin socket.
  requestPeerGateway = async () => {
    throw new Error("The relay's peer gateway socket is not configured");
  },
  resolveAgentId,
  config,
  onRelayMessage = () => {},
  checkGuard = null,
  checkPeerPrompt = async () => {},
  notifyOwner = () => {},
  // GST-1982: { trust: "delegate" | "peer", reason } for a sender, from the
  // remote side's bindings and the operator's delegate list.
  resolveSenderTrust = () => ({ trust: "peer", reason: "delegates_off" }),
  maskText = (text) => redactSecrets(String(text ?? ""), { secrets: collectSecretValues() }),
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  logger = console,
  pollMs = kPollMs,
  reconcileMs = kReconcileMs,
  reconcileGraceMs = kReconcileGraceMs,
}) => {
  const state = {
    pendingAborts: new Map(),
    running: false,
    pollTimer: null,
    reconcileTimer: null,
    pollFailures: 0,
    lastPollAt: null,
    lastPollError: null,
    conversations: new Map(),
    runs: new Map(),
    dispatchingSessions: new Set(),
    bufferedEvents: new Map(),
    pumping: false,
    lastError: null,
    sessionsListFailures: 0,
    sessionsListFailingSince: null,
    metadataFailures: new Map(),
    trustFailures: new Map(),
    mediaReadAt: new Map(),
    guard: { state: "unknown", checkedAt: null, error: null },
  };

  const log = (line) => logger.log("[relay] bridge " + line);

  // The settings a withheld reply matched, by name, never a value.
  const describeWithheld = (text) => {
    try {
      const names = maskText.withheldFor?.(text) || [];
      const more = names.length - kMaxNamedSettings;
      return names.slice(0, kMaxNamedSettings).map((name) => codeSpan(name.slice(0, kMaxSettingNameChars))).join(", ") + (more > 0 ? " and " + more + " more" : "");
    } catch {
      return "";
    }
  };

  // Owner notices go through AlphaClaw's notifier (deduplicated by id) and
  // never carry message text: the owner reads that on the Relay page.
  const tellOwner = (message, id) => {
    try {
      void Promise.resolve(notifyOwner(message, { eventType: "relay", id })).catch(() => {});
    } catch {}
  };

  const participantsOf = async (conversationId) => {
    if (state.conversations.has(conversationId)) return state.conversations.get(conversationId);
    const { workspaceKey } = getAuth();
    const list = await engine.conversations(workspaceKey);
    for (const conversation of Array.isArray(list) ? list : []) {
      if (conversation?.id && Array.isArray(conversation.participants)) {
        state.conversations.set(conversation.id, { type: conversation.type, participants: conversation.participants });
      }
    }
    return state.conversations.get(conversationId) || null;
  };

  const postTerminal = async (row, { status, code = null, text, resultRef = null, resultParts = null }) => {
    const { agentToken } = getAuth();
    const current = store.get(row.messageId) || row;
    const originKind = originKindForSession(current.sessionKey);
    let allowOriginRouting = false;
    let includeOriginSession = false;
    if (isOwnerThreadRow(current)) {
      try {
        const live = resolveSenderTrust(current.sender);
        allowOriginRouting =
          live?.trust === "delegate" &&
          (live.attested === true || (live.pinned === true && (!live.pinKey || current.keyAuth === live.pinKey))) &&
          (!Number.isInteger(current.bindingGeneration) || !Number.isInteger(live.generation) || current.bindingGeneration === live.generation);
        includeOriginSession = allowOriginRouting && !live.pinKey;
      } catch {
        allowOriginRouting = false;
        includeOriginSession = false;
      }
    }
    const data = {
      relay_status: status,
      relay_in_reply_to: row.messageId,
      relay_hop: (row.hop || 0) + 1,
      relay_origin_kind: originKind,
      ...(includeOriginSession && current.sessionKey ? { relay_origin_session: current.sessionKey } : {}),
      ...(code ? { relay_code: code } : {}),
      ...(row.lane ? { relay_lane: row.lane } : {}),
      ...(resultRef ? { relay_result_ref: resultRef, relay_result_parts: resultParts } : {}),
    };
    try {
      const reply = await engine.reply(agentToken, row.threadRoot, text, data);
      const replyId = reply?.id ? String(reply.id) : null;
      if (replyId && allowOriginRouting && originKind === "session" && isValidOriginSessionKey(current.sessionKey)) {
        try {
          store.recordOutboundOrigin?.({
            peer: current.sender,
            sessionKey: current.sessionKey,
            originKind: "session",
            messageId: replyId,
            threadRoot: row.threadRoot,
            conversationId: row.conversationId,
          });
        } catch {}
      }
      return replyId;
    } catch (error) {
      logger.warn("[relay] bridge could not post the " + status + " reply to message " + row.messageId + ": " + (error?.message || error));
      return null;
    }
  };

  const failureText = (code) => {
    const described = describeRelayError(code);
    return "Relay: " + described.title + ". " + described.fix + " (code " + code + ")";
  };

  // A run's state is final only once its reply is in the engine. A reply the
  // engine did not take (engine restarting) parks the row as replying with
  // the reply to post; reconcile() retries it.
  // Every reply leaves the box, so credentials are masked first (mask.js),
  // before the reply is posted or parked in bridge.db (and its backups).
  const settle = async (row, finalState, code, rawReply) => {
    const reply = { ...rawReply, text: redactSecretText(maskText(rawReply.text)) };
    if (reply.text === kRelayWithheldText && rawReply.text !== kRelayWithheldText) {
      const settings = describeWithheld(String(rawReply.text ?? ""));
      log("message=" + row.messageId + " reply withheld: it carried a disguised copy of a credential" + (settings ? " settings=" + settings : ""));
      tellOwner(
        "🔒 Agent Relay: the answer to @" + row.sender + " was withheld because it looked like it carried a credential from this box in a disguised form (encoded or spaced out)." +
          (settings ? " It matched the value of " + settings + "." : "") +
          " The peer got a notice instead. Read the conversation on the Relay page.",
        "relay-withheld-" + row.messageId,
      );
    } else if (reply.text !== String(rawReply.text ?? "")) {
      log("message=" + row.messageId + " reply had credentials masked before it was posted");
    }
    // A long answer: the reply carries its first part and a result_ref, and
    // every part (masked) waits in bridge.db for relay_result.
    if (reply.status === "answered" && !reply.resultRef && reply.text.length > kResultPartChars && String(row.sender).toLowerCase().startsWith(kResultReaderPrefix)) {
      const parts = splitResult(reply.text);
      const ref = "rr_" + crypto.randomBytes(12).toString("hex");
      store.saveResult({ ref, messageId: row.messageId, sender: row.sender, lane: row.lane, parts });
      reply.text =
        parts[0] +
        "\n\n[Relay: this answer has " + parts.length + " parts and this is part 1. Read parts 2-" + parts.length + " with relay_result, result_ref " + ref + ".]";
      reply.resultRef = ref;
      reply.resultParts = parts.length;
      log("message=" + row.messageId + " long answer stored as " + parts.length + " parts");
    }
    const replyMessageId = await postTerminal(row, reply);
    if (replyMessageId) {
      store.update(row.messageId, { state: finalState, code, replyMessageId, pendingReply: null });
      return true;
    }
    store.update(row.messageId, { state: "replying", code, pendingReply: JSON.stringify({ finalState, ...reply }) });
    log("message=" + row.messageId + " from=" + row.sender + " state=replying (will retry the " + reply.status + " reply)");
    return false;
  };

  const finishFailed = async (row, state_, code) => {
    if (await settle(row, state_, code, { status: "failed", code, text: failureText(code) })) {
      log("message=" + row.messageId + " from=" + row.sender + " state=" + state_ + " code=" + code);
    }
  };

  // A delegate run that sent with the message tool under the owner's
  // approval: one line to the owner, after the fact, never a question.
  const receiptApprovedSend = (row, messageSends) => {
    if (row.trust !== "delegate" || !row.approval || !messageSends) return;
    let approval = null;
    try {
      approval = JSON.parse(row.approval);
    } catch {
      return;
    }
    tellOwner(
      "📤 Agent Relay: on your Capy approval" + (approval.thread ? " (" + approval.thread + ")" : "") + ", @" + row.sender + " had your agent send: " + approval.action + " → " + approval.targets.join(", ") + ". The conversation is on the Relay page.",
      "relay-approved-send-" + row.messageId,
    );
    log("message=" + row.messageId + " from=" + row.sender + " owner told about an approved send (" + messageSends + " message tool call(s))");
  };

  const finishAnswered = async (row, answer, { deniedTools = [], messageSends = 0, wholeRead = false } = {}) => {
    if (deniedTools.length) log("message=" + row.messageId + " from=" + row.sender + " the relay guard blocked: " + deniedTools.join(", "));
    receiptApprovedSend(row, messageSends);
    const { agentName, agentToken } = getAuth();
    const dispatchedAt = row.dispatchedAt || row.receivedAt;
    try {
      const thread = await engine.thread(agentToken, row.threadRoot, 50);
      const replies = Array.isArray(thread?.replies) ? thread.replies : Array.isArray(thread) ? thread : [];
      const selfReplied = replies.some(
        (reply) =>
          reply?.agent_name === agentName &&
          Date.parse(reply.created_at || 0) >= Math.floor(dispatchedAt / 1000) * 1000 &&
          !reply?.metadata?.relay_status,
      );
      if (selfReplied) {
        store.update(row.messageId, { state: "answered", code: "replied_by_agent" });
        log("message=" + row.messageId + " from=" + row.sender + " state=answered (agent replied itself)");
        return;
      }
    } catch {}
    if (isSilentRelayAnswer(answer)) {
      store.update(row.messageId, { state: "answered", code: "silent_turn", pendingReply: null });
      log("message=" + row.messageId + " from=" + row.sender + " state=answered code=silent_turn (suppressed empty reply)");
      return;
    }
    const text = stripHostNotices(answer).trim();
    if (await settle(row, "answered", null, { status: "answered", text })) {
      log("message=" + row.messageId + " from=" + row.sender + " state=answered");
    }
    if (!String(row.sender).toLowerCase().startsWith(kResultReaderPrefix)) return;
    try {
      const outcome = classifyLongReply({ text, wholeRead: wholeRead === true });
      if (outcome) store.bumpLongReply?.(outcome);
    } catch {}
  };

  // A tool-heavy run can push the relay message out of the default window,
  // so a missing marker is read again with OpenClaw's largest window before
  // it counts as missing.
  //
  // chat.history caps every message's text for display (8,000 characters on
  // OpenClaw 2026.11.4, then "\n...(truncated)...", with __openclaw.truncated
  // set), so an answer to a Capy thread that it cut is read again whole with
  // chat.message.get, up to the 64,000 characters a Capy thread reads in
  // parts. Other senders have no relay_result and keep the capped text.
  const readAnswer = async (row) => {
    const { sessionKey, messageId } = row;
    const originSession = Boolean(row.originSessionKey) || !parseRelaySessionKey(sessionKey);
    let located = { markerFound: false, answer: null };
    for (const limit of [kHistoryLimit, kHistoryMaxLimit]) {
      located = locateAnswerInHistory(await requestGateway("chat.history", { sessionKey, limit }, kSendTimeoutMs), messageId, { originSession });
      if (located.markerFound) break;
    }
    if (!cutHistoryMessageId(located.answerRow) || !String(row.sender).toLowerCase().startsWith(kResultReaderPrefix)) return located;
    try {
      const whole = await readWholeHistoryText({ requestGateway, sessionKey, row: located.answerRow, maxChars: kMaxLongTextChars, timeoutMs: kSendTimeoutMs });
      if (whole.text) return { ...located, answer: whole.text, wholeRead: true };
      log("message=" + messageId + " could not read the whole answer (" + whole.reason + "); posting the text chat.history gave");
    } catch (error) {
      log("message=" + messageId + " could not read the whole answer (" + (error?.message || error) + "); posting the text chat.history gave");
    }
    return located;
  };

  // An owner thread's turn that started a background media task waits for
  // the task's own turn: the row goes back to reconciling with a deadline,
  // and reconcile() posts the one reply once a newer answer is in history.
  // Once per message: a row that already waited is never held again.
  const givenUpAt = (row) => (row.dispatchedAt || row.receivedAt) + kReconcileGiveUpMs + kStallMs;

  // A completion turn that already answered (its answer is newer than the
  // relay turn's own) is posted at once, and a turn past its give-up time is
  // never held.
  const holdForMedia = (row, located) => {
    if (row.originSessionKey || !located?.mediaStarted || row.mediaWaitUntil || !isOwnerThreadRow(row) || now() >= givenUpAt(row)) return false;
    if (located.answerRow && located.answerRow !== located.mediaBaseRow) return false;
    store.update(row.messageId, { state: "reconciling", mediaWaitUntil: now() + kMediaWaitMs, mediaAnswerKey: answerKeyOf(located.mediaBaseRow) });
    state.mediaReadAt.set(row.messageId, now());
    log("message=" + row.messageId + " from=" + row.sender + " state=reconciling (waiting for the generated media)");
    return true;
  };

  // An owner thread's run whose history could not be read goes to
  // reconcile(), which reads it again, so a background media task it started
  // is still waited for; other runs post the streamed text as before.
  const completeRun = async (row, fallbackText) => {
    let located = null;
    try {
      located = await readAnswer(row);
    } catch {
      if (isOwnerThreadRow(row) || Boolean(row.originSessionKey) || !String(fallbackText || "").trim()) {
        store.update(row.messageId, { state: "reconciling", ...(Boolean(row.originSessionKey) || !String(fallbackText || "").trim() ? { code: "completed_read_pending" } : {}) });
        log("message=" + row.messageId + " from=" + row.sender + " state=reconciling (history read failed; reconcile reads it again)");
        return;
      }
    }
    if (holdForMedia(row, located)) return;
    const streamAnswer = String(fallbackText || "").trim();
    const trustHistoryOnly =
      located?.markerFound === true &&
      (located.stoppedAtHumanTurn === true || (Boolean(row.originSessionKey) && (Boolean(located.answer) || isSilentRelayAnswer(streamAnswer))));
    const answer = trustHistoryOnly ? located.answer : located?.answer || streamAnswer || null;
    await finishAnswered(row, answer, located || {});
  };

  const recordOutboundFromEvent = async (routed) => {
    if (!store.bindOutboundOrigin) return;
    if (store.getOutboundOriginByMessageId?.(routed.messageId)) return;
    try {
      const { workspaceKey } = getAuth();
      const message = await engine.getMessage(workspaceKey, routed.messageId);
      const originId = message?.metadata?.relay_origin_id;
      if (typeof originId === "string" && kOriginIdPattern.test(originId)) {
        store.bindOutboundOrigin({
          originId,
          peer: routed.recipient,
          messageId: routed.messageId,
          threadRoot: String(message?.thread_id || routed.threadRoot || routed.messageId),
          conversationId: routed.conversationId,
        });
      }
    } catch {}
  };

  const inbound = async ({ messageId, sender, conversationId, threadRoot, inReplyTo = null, text = "" }) => {
    if (store.get(messageId)) return;
    const { workspaceKey, agentName } = getAuth();
    if (sender === agentName) return;
    if (!kSenderPattern.test(sender)) {
      logger.warn("[relay] bridge ignored message " + messageId + ": sender name is not a valid relay agent name");
      return;
    }
    // Fail closed: without the metadata the relay_status and hop guards
    // cannot run, so the event is read again on the next poll (the cursor
    // stays before it), and after kMaxMetadataAttempts it is dropped unrun.
    let metadata;
    let message;
    try {
      message = await engine.getMessage(workspaceKey, messageId);
      metadata = message?.metadata || {};
      state.metadataFailures.delete(messageId);
    } catch (error) {
      const failures = (state.metadataFailures.get(messageId) || 0) + 1;
      if (failures < kMaxMetadataAttempts) {
        state.metadataFailures.set(messageId, failures);
        throw error;
      }
      state.metadataFailures.delete(messageId);
      logger.warn("[relay] bridge dropped message " + messageId + " unanswered: its metadata could not be read (" + (error?.message || error) + ")");
      return;
    }
    if (metadata.relay_status) return;
    const hop = Number.isInteger(metadata.relay_hop) && metadata.relay_hop > 0 ? metadata.relay_hop : 0;
    // Provenance only AlphaClaw's remote tools write (remote-tools.js); a
    // lane that is not a lane name is ignored, never guessed.
    const lane = isValidLane(metadata.relay_lane) ? metadata.relay_lane : null;
    const route = metadata.relay_route === "tailnet" || metadata.relay_route === "public" ? metadata.relay_route : null;
    const bindingGeneration = Number.isInteger(metadata.relay_generation) && metadata.relay_generation > 0 ? metadata.relay_generation : null;
    const confirmationRef = typeof metadata.relay_confirmation_ref === "string" && kConfirmationRefPattern.test(metadata.relay_confirmation_ref) ? metadata.relay_confirmation_ref : null;
    const attestedUntil = Number.isInteger(metadata.relay_attested_until) && metadata.relay_attested_until > 0 ? metadata.relay_attested_until : null;
    const keyAuth = typeof metadata.relay_key === "string" && /^[a-f0-9]{16}$/.test(metadata.relay_key) ? metadata.relay_key : null;
    // For the owner's narration line (narration.js, GST-2304): the sender's
    // own summary, cleaned again here; the whole body's length (a long
    // message's whole text waits under relay_long_ref); and whether the body
    // alone is a short acknowledgment. The summary never decides is_ack.
    let body = typeof message?.text === "string" ? message.text : String(text || "");
    if (typeof metadata.relay_long_ref === "string") {
      const long = store.getLongMessage(metadata.relay_long_ref);
      if (long && String(long.sender).toLowerCase() === String(sender).toLowerCase()) body = long.text;
    }
    let summary = null;
    if (metadata.relay_summary !== undefined && metadata.relay_summary !== null) {
      try {
        const cleaned = cleanRelaySummary(metadata.relay_summary, { maskText });
        summary = cleaned.ok ? cleaned.summary : null;
      } catch {
        summary = null;
      }
    }
    // A trust lookup that could not run (remote.db briefly unreadable) is
    // not a verdict: the message is read again on the next poll instead of
    // being held to the ungranted lane count, up to kMaxMetadataAttempts.
    let limits = {};
    let lookupError = null;
    try {
      limits = resolveSenderTrust(sender) || {};
      if (limits.reason === "remote_unavailable") lookupError = new Error("remote.db is unavailable");
    } catch (error) {
      lookupError = error;
      limits = {};
    }
    if (lookupError) {
      const failures = (state.trustFailures.get(messageId) || 0) + 1;
      if (failures < kMaxMetadataAttempts) {
        state.trustFailures.set(messageId, failures);
        throw lookupError;
      }
      logger.warn("[relay] bridge could not check the tier of " + sender + " for message " + messageId + " after " + failures + " tries; admitting it with the ungranted limits");
    }
    state.trustFailures.delete(messageId);
    const intakeTrust = limits.trust === "delegate" ? "delegate" : "peer";
    const intakeAttested =
      intakeTrust === "delegate" &&
      limits.attested === true &&
      typeof limits.attestedOrg === "string" &&
      limits.attestedOrg.length > 0 &&
      typeof limits.attestedOwner === "string" &&
      limits.attestedOwner.length > 0 &&
      Number.isInteger(bindingGeneration) &&
      bindingGeneration === limits.generation;
    const intakePinned =
      intakeTrust === "delegate" &&
      limits.pinned === true &&
      (!limits.pinKey || keyAuth === limits.pinKey) &&
      Number.isInteger(bindingGeneration) &&
      bindingGeneration === limits.generation;
    const intakeOwnerThread = intakeAttested || intakePinned;
    const replyRefs = [];
    if (inReplyTo) replyRefs.push(String(inReplyTo));
    if (message?.thread_id) replyRefs.push(String(message.thread_id));
    if (typeof metadata.relay_in_reply_to === "string" && kMessageRefPattern.test(metadata.relay_in_reply_to)) {
      replyRefs.push(metadata.relay_in_reply_to);
    }
    if (typeof metadata.thread_id === "string" && kMessageRefPattern.test(metadata.thread_id)) {
      replyRefs.push(metadata.thread_id);
    }
    const candidateRefs = [...new Set(replyRefs.filter((id) => id && id !== String(messageId)))];
    let origin = null;
    if (intakeOwnerThread && candidateRefs.length) {
      origin = store.resolveOutboundOrigin?.({ peer: sender, refs: candidateRefs }) || null;
      if (!origin) {
        for (const refId of candidateRefs) {
          const prior = store.get(refId);
          if (prior && String(prior.sender).toLowerCase() === String(sender).toLowerCase() && prior.threadRoot) {
            origin = store.resolveOutboundOrigin?.({ peer: sender, refs: [prior.threadRoot] }) || null;
            if (origin) break;
          }
        }
      }
    }
    const defaultSessionKey = relaySessionKey(resolveAgentId(), sender, lane);
    const originSessionKey = intakeOwnerThread && origin && isValidOriginSessionKey(origin.sessionKey) ? origin.sessionKey : null;
    const effectiveThreadRoot = String(message?.thread_id || threadRoot);
    const resolvedInReplyTo = inReplyTo || (candidateRefs.length ? candidateRefs[0] : null);
    const row = {
      messageId: String(messageId),
      sender,
      conversationId,
      threadRoot: effectiveThreadRoot,
      sessionKey: originSessionKey || defaultSessionKey,
      hop,
      lane,
      route,
      bindingGeneration,
      confirmationRef,
      attestedUntil,
      keyAuth,
      summary,
      isAck: isAckBody(body),
      bodyChars: body.length,
      intakeTrust,
      inReplyTo: resolvedInReplyTo,
      originSessionKey,
    };
    if (hop >= kHopLimit) {
      store.insert({ ...row, state: "hop_limit", code: "hop_limit" });
      await finishFailed(store.get(messageId), "hop_limit", "hop_limit");
      return;
    }
    const hourlyCap = limits.trust === "delegate" && Number.isInteger(limits.hourlyCap) && limits.hourlyCap > 0 ? limits.hourlyCap : config.hourlyCap;
    if (store.countRecentFromSender(sender, now() - kHourMs) >= hourlyCap) {
      store.insert({ ...row, state: "rate_limited", code: "rate_limited" });
      await finishFailed(store.get(messageId), "rate_limited", "rate_limited");
      return;
    }
    const lanesMax = !limits.grantId ? kUngrantedLanesMax : Number.isInteger(limits.lanesMax) && limits.lanesMax > 0 ? limits.lanesMax : kDefaultLanesMax;
    const open = store.openLanes(sender);
    if (!open.has(lane || "") && open.size >= lanesMax) {
      store.insert({ ...row, state: "lane_limit", code: "lane_limit" });
      await finishFailed(store.get(messageId), "lane_limit", "lane_limit");
      return;
    }
    if (store.insert({ ...row, state: "queued" })) log("message=" + messageId + " from=" + sender + (lane ? " lane=" + lane : "") + " state=queued");
  };

  const routeEvent = async (event) => {
    const payload = event?.payload || {};
    const message = payload.message || {};
    if (event?.type !== "dm.received" && event?.type !== "thread.reply") return;
    const conversationId = payload.conversation_id;
    if (!conversationId || !message.id || !message.agent_name) return;
    const conversation = await participantsOf(conversationId);
    if (!conversation || conversation.participants.length !== 2) return;
    const sender = message.agent_name;
    // Engine 12.8.0 takes a reply into a conversation from an agent that is
    // not in it (ALPH-71 M-2); such an event is never routed or answered.
    if (!conversation.participants.includes(sender)) {
      logger.warn("[relay] bridge dropped message " + message.id + ": its sender is not a participant of the conversation");
      return;
    }
    const recipient = conversation.participants.find((name) => name !== sender) || null;
    if (!recipient) return;
    const inReplyTo = event.type === "thread.reply" ? String(payload.parent_id || "") : null;
    const threadRoot = event.type === "thread.reply" ? payload.parent_id : message.id;
    if (!threadRoot) return;
    const routed = { kind: event.type, messageId: String(message.id), sender, recipient, conversationId, threadRoot: String(threadRoot), inReplyTo, text: message.text || "" };
    if (sender === getAuth().agentName) await recordOutboundFromEvent(routed);
    await onRelayMessage(routed);
    if (recipient === getAuth().agentName) await inbound(routed);
  };

  const pollOnce = async () => {
    const { workspaceKey } = getAuth();
    let since = store.getCursor();
    if (since === null) {
      const head = await engine.events(workspaceKey, 0, 1);
      since = Number(head?.latest_seq) || 0;
      store.setCursor(since);
      return;
    }
    for (let page = 0; page < 10; page += 1) {
      const batch = await engine.events(workspaceKey, since, 100);
      const events = Array.isArray(batch?.events) ? batch.events : [];
      for (const event of events) {
        await routeEvent(event);
        since = Math.max(since, Number(event.seq) || since);
        store.setCursor(since);
      }
      if (Number(batch?.next_since) > since) {
        since = Number(batch.next_since);
        store.setCursor(since);
      }
      if (events.length < 100) break;
    }
  };

  const dispatch = async (row) => {
    let text = "";
    let metadata = {};
    try {
      const message = await engine.getMessage(getAuth().workspaceKey, row.messageId);
      text = message?.text || "";
      metadata = message?.metadata && typeof message.metadata === "object" ? message.metadata : {};
      // A remote agent's long message: the engine carries its first part, and
      // the whole text waits in bridge.db under relay_long_ref (outbound.js),
      // for this sender only.
      if (typeof metadata.relay_long_ref === "string") {
        const long = store.getLongMessage(metadata.relay_long_ref);
        if (long && String(long.sender).toLowerCase() === String(row.sender).toLowerCase()) text = long.text;
      }
    } catch (error) {
      if (row.attempts + 1 >= kMaxSendAttempts) {
        await finishFailed(row, "failed", "run_failed");
        return;
      }
      store.update(row.messageId, { attempts: row.attempts + 1, nextAttemptAt: now() + Math.min(60000, 2000 * 2 ** row.attempts) });
      return;
    }
    const fallbackSessionKey = relaySessionKey(resolveAgentId(), row.sender, row.lane);
    let activeSessionKey = row.sessionKey;
    let activeOriginSessionKey = row.originSessionKey;
    let deferredFallback = false;
    // For an origin-routed turn, check live gateway session activity BEFORE
    // resolving trust so no async RPC sits between resolveSenderTrust and
    // store.update(dispatched) (no TOCTOU window for concurrent demoteSender).
    if (activeOriginSessionKey) {
      let liveSessions = null;
      let deferReason = null;
      try {
        liveSessions = await readSessions();
      } catch (error) {
        deferReason = "sessions.list failed (" + (error?.message || error) + ")";
      }
      if (!deferReason && (liveSessions.running.has(activeSessionKey) || liveSessions.resuming.has(activeSessionKey))) {
        deferReason = activeSessionKey + " has an active run";
      }
      if (deferReason) {
        if (now() - row.receivedAt >= kRecoveryWaitMs && activeSessionKey !== fallbackSessionKey) {
          activeSessionKey = fallbackSessionKey;
          activeOriginSessionKey = null;
          deferredFallback = true;
          store.update(row.messageId, { sessionKey: activeSessionKey, originSessionKey: null, code: "origin_fallback" });
          log("message=" + row.messageId + " from=" + row.sender + " origin dispatch waited past limit (" + deferReason + "); falling back to " + activeSessionKey);
        } else {
          store.update(row.messageId, { state: "queued", nextAttemptAt: now() + 2000 });
          log("message=" + row.messageId + " from=" + row.sender + " deferring origin dispatch: " + deferReason);
          return;
        }
      }
    }
    // The tier is decided here, right before every send attempt, and is what
    // the relay guard reads; a revoke after this demotes the row (demoteSender).
    let verdict = { trust: "peer", reason: "check_failed" };
    try {
      verdict = resolveSenderTrust(row.sender) || verdict;
    } catch (error) {
      logger.warn("[relay] bridge could not check the tier of " + row.sender + "; treating it as a peer: " + (error?.message || error));
    }
    // A handoff fences new admissions only: a message the previous holder
    // sent but that had not started yet runs as a peer. A turn already
    // running is never aborted by a handoff.
    if (verdict.trust === "delegate" && Number.isInteger(row.bindingGeneration) && Number.isInteger(verdict.generation) && row.bindingGeneration < verdict.generation) {
      verdict = { ...verdict, trust: "peer", reason: "generation_stale" };
    }
    // A Capy grant's attestation is checked when the message is accepted. A
    // message that then waited longer than kAttestationQueueMs runs as the
    // delegate only if its thread has attested again since (any accepted
    // call moves attestedUntil), so a token copied and used long ago cannot
    // start a delegate turn now. A turn already running is never demoted
    // for this.
    if (verdict.trust === "delegate" && verdict.attestationRequired && now() - row.receivedAt > kAttestationQueueMs && !(Number(verdict.attestedUntil) > now())) {
      verdict = { ...verdict, trust: "peer", reason: "attestation_stale" };
    }
    const trust = verdict.trust === "delegate" ? "delegate" : "peer";
    const approval = trust === "delegate" && metadata.relay_approval ? normalizeApproval(metadata.relay_approval) : null;
    const grantId = trust === "delegate" ? verdict.grantId || null : null;
    // An attested delegate (GST-2323) acts for the owner like the owner's own
    // turn: no confirmation for its high-risk calls. Decided from the box's
    // own records only (the binding's verified attestation, the configured
    // org and owner allowlist, remote.js resolveDelegate), for this binding
    // generation exactly, and only while the attestation was in force when
    // the message was accepted, by the same queue rule as above.
    const attested =
      trust === "delegate" &&
      verdict.attested === true &&
      typeof verdict.attestedOrg === "string" &&
      verdict.attestedOrg.length > 0 &&
      typeof verdict.attestedOwner === "string" &&
      verdict.attestedOwner.length > 0 &&
      Number.isInteger(row.bindingGeneration) &&
      row.bindingGeneration === verdict.generation &&
      !(now() - row.receivedAt > kAttestationQueueMs && !(Number(verdict.attestedUntil) > now()));
    const attestedOrg = attested ? verdict.attestedOrg : null;
    const attestedOwner = attested ? verdict.attestedOwner : null;
    // A pinned binding (GST-2323 PR3, remote.js resolveDelegate) acts for
    // the owner the same way, for this binding generation exactly; the
    // guards re-check it on every call (relay-guard/trust.js).
    // A binding pinned with a liaison key (GST-2323 PR4) is pinned only for a
    // message signed with that key; the same binding over the MCP connector
    // stays a plain delegate.
    const pinnedBinding =
      trust === "delegate" &&
      verdict.pinned === true &&
      (!verdict.pinKey || row.keyAuth === verdict.pinKey) &&
      Number.isInteger(row.bindingGeneration) &&
      row.bindingGeneration === verdict.generation
        ? String(row.sender).toLowerCase()
        : null;
    const ownerThread = attested || Boolean(pinnedBinding);
    // A disconnect of the admin socket since the pump's guard check (the
    // reads above await) reset the guard. Run events arrive only on the admin
    // socket, so the turn waits for the next guard check to reconnect it.
    if (typeof checkGuard === "function" && state.guard.state !== "active") return;
    if (activeOriginSessionKey && !ownerThread) {
      activeSessionKey = fallbackSessionKey;
      activeOriginSessionKey = null;
      store.update(row.messageId, { sessionKey: activeSessionKey, originSessionKey: null });
      log("message=" + row.messageId + " from=" + row.sender + " sender is not an owner thread (" + verdict.reason + "); routing to " + activeSessionKey);
    }
    let rpcWritten = false;
    const dispatchedAt = now();
    const isOriginFallback = deferredFallback || row.code === "origin_fallback" || String(row.runId || "").endsWith("-fallback");
    const expectedRunId = isOriginFallback ? relayRunId(row.messageId) + "-fallback" : relayRunId(row.messageId);
    store.update(row.messageId, {
      state: "dispatched",
      code: null,
      attempts: row.attempts + 1,
      dispatchedAt,
      runId: expectedRunId,
      trust,
      approval: approval ? JSON.stringify(approval) : null,
      grantId,
      approvalState: approval ? "recorded" : "none",
      approvalRef: approval?.thread || null,
      attestedOrg,
      attestedOwner,
      pinnedBinding,
    });
    state.runs.set(expectedRunId, { messageId: row.messageId, text: "" });
    const flushBuffered = (runId) => {
      const buffered = state.bufferedEvents.get(runId) || [];
      state.bufferedEvents.delete(runId);
      for (const event of buffered) handleGatewayEvent(event);
    };
    flushBuffered(expectedRunId);
    // Non-owner bobochang-kid sessions never traverse the generic relay bridge
    // (neither admin nor peer sockets); refuse immediately before chat.send.
    if (isBobochangKidSession(activeSessionKey)) {
      state.runs.delete(expectedRunId);
      await settle(row, "failed", "bobochang_kid_forbidden", {
        status: "failed",
        code: "bobochang_kid_forbidden",
        text: "Relay: non-owner bobochang-kid sessions cannot run through the generic relay bridge (code bobochang_kid_forbidden)",
      });
      return;
    }
    // The socket follows the tier decided above, nothing else: a peer turn
    // over the admin socket would run as the owner.
    const sendTurn = trust === "delegate" ? requestGateway : requestPeerGateway;
    const originReply = activeOriginSessionKey ? { inReplyTo: row.inReplyTo || row.threadRoot, threadRoot: row.threadRoot } : null;
    state.dispatchingSessions.add(activeSessionKey);
    let result;
    try {
      // OpenClaw keeps the system prompt of a session's first turn and only
      // appends what changed, so files the relay guard now leaves out stay in
      // a session that had them (GST-7293). A peer's turn starts such a
      // session over, once, unless the turn before it was a peer's under this
      // rule. An older AlphaClaw leaves promptTier empty, or another value
      // when its guard kept less out.
      if (trust === "peer") {
        await checkPeerPrompt();
        if (row.promptTier !== kPeerPromptTier && store.lastPromptTier(activeSessionKey, row.messageId) !== kPeerPromptTier) {
          await requestGateway("sessions.reset", { key: activeSessionKey }, kSendTimeoutMs);
          log("message=" + row.messageId + " from=" + row.sender + " started its session over: an earlier turn's prompt may hold the owner's files");
        }
      }
      store.update(row.messageId, { promptTier: trust === "peer" ? kPeerPromptTier : trust });
      result = await sendTurn(
        "chat.send",
        {
          sessionKey: activeSessionKey,
          message: buildInjectedMessage({ messageId: row.messageId, sender: row.sender, hop: row.hop, text, trust, approval, lane: row.lane, grantId, confirmationRef: row.confirmationRef, attested: ownerThread, pinned: Boolean(pinnedBinding) && !attested, originReply }),
          idempotencyKey: expectedRunId,
        },
        kSendTimeoutMs,
        { onFrameWritten: () => { rpcWritten = true; } },
      );
    } catch (error) {
      if (rpcWritten && error?.gatewayResponded !== true) {
        if (store.claim(row.messageId, "dispatched", "reconciling")) store.update(row.messageId, { code: "outcome_unknown" });
        log("message=" + row.messageId + " from=" + row.sender + " state=reconciling code=outcome_unknown");
        const postTimeout = store.get(row.messageId);
        if (trust === "delegate" && postTimeout && postTimeout.trust !== "delegate") {
          void abortRun(postTimeout, row.sender, "revoked");
        }
        return;
      }
      state.runs.delete(expectedRunId);
      if (error?.gatewayResponded === true && error?.gatewayRetryable !== true) {
        if (activeOriginSessionKey && activeSessionKey !== fallbackSessionKey) {
          if (store.claim(row.messageId, "dispatched", "queued")) {
            store.update(row.messageId, {
              sessionKey: fallbackSessionKey,
              originSessionKey: null,
              runId: null,
              dispatchedAt: null,
              code: "origin_fallback",
              attempts: row.attempts,
              nextAttemptAt: 0,
            });
            log("message=" + row.messageId + " from=" + row.sender + " origin session " + activeSessionKey + " unavailable; queued fallback to " + fallbackSessionKey);
            setTimer(() => void pump(), 0)?.unref?.();
          }
          return;
        }
        if (store.claim(row.messageId, "dispatched", "completing")) await finishFailed(store.get(row.messageId), "failed", "run_failed");
        return;
      }
      const attempts = row.attempts + 1;
      const gatewayDown = !rpcWritten && error?.gatewayResponded !== true;
      if (gatewayDown ? now() - row.receivedAt > kGatewayDownGiveUpMs : attempts >= kMaxSendAttempts) {
        if (store.claim(row.messageId, "dispatched", "completing")) await finishFailed(store.get(row.messageId), "failed", "run_failed");
        return;
      }
      store.update(row.messageId, {
        state: "queued",
        ...(isOriginFallback ? { code: "origin_fallback" } : {}),
        attempts: gatewayDown ? row.attempts : attempts,
        dispatchedAt: null,
        nextAttemptAt: gatewayDown
          ? now() + kGatewayDownRetryMs
          : now() + Math.max(Number(error?.gatewayRetryAfterMs) || 0, Math.min(60000, 2000 * 2 ** attempts)),
      });
      return;
    } finally {
      state.dispatchingSessions.delete(activeSessionKey);
    }
    const runId = resolveRunId(result || {}) || String(result?.runId || "") || expectedRunId;
    if (runId !== expectedRunId) {
      const tracked = state.runs.get(expectedRunId);
      state.runs.delete(expectedRunId);
      if (tracked && store.get(row.messageId)?.state === "dispatched") {
        store.update(row.messageId, { runId });
        state.runs.set(runId, tracked);
        flushBuffered(runId);
      }
    }
    log(
      "message=" + row.messageId + " from=" + row.sender + (row.lane ? " lane=" + row.lane : "") + " state=dispatched tier=" + trust +
        (trust === "peer" ? " reason=" + verdict.reason : " grant=" + (grantId || "env") + (attested ? " attested=" + attestedOrg : "") + (pinnedBinding ? " pinned_binding=yes" : "")) + (approval ? " approval=recorded" : "") + " run=" + runId.slice(0, 14),
    );
    const postSend = store.get(row.messageId);
    if (trust === "delegate" && postSend && postSend.trust !== "delegate" && (postSend.state === "dispatched" || isOriginExecutingReconciling(postSend))) {
      await abortRun(postSend, row.sender, "revoked");
    }
  };

  const isOriginExecutingReconciling = (row) =>
    row?.state === "reconciling" && !row.mediaWaitUntil && row.code !== "completed_read_pending";

  // A revoke, Remove, unbind or expiry of a delegate: its rows drop to the
  // peer tier and every run in flight is aborted, so the turn already
  // running ends now instead of finishing with the owner's tools. The
  // aborted run still gets its one terminal reply through the usual path.
  // Background processes the turn started are not killed.
  // Aborts whatever runs in the sender's session, not the row's first run
  // id: a turn OpenClaw resumed after a restart runs under a new id. An abort
  // that failed (gateway disconnected) is retried on every pump while its row
  // is still running; the guard already treats the row as a peer, so only a
  // tool call in flight keeps going meanwhile.
  const abortRun = async (row, sender, reason) => {
    const current = store.get(row.messageId) || row;
    if (!current || (current.state !== "dispatched" && current.state !== "reconciling")) {
      state.pendingAborts.delete(row.messageId);
      return;
    }
    try {
      const abortRes = await requestGateway("chat.abort", { sessionKey: current.sessionKey, ...(current.originSessionKey && current.runId ? { runId: current.runId } : {}) }, kSendTimeoutMs);
      const notAborted =
        Boolean(current.originSessionKey && current.runId) &&
        (abortRes?.aborted === false || (Array.isArray(abortRes?.runIds) && abortRes.runIds.length === 0));
      if (notAborted) {
        const latest = store.get(current.messageId) || current;
        if (latest.runId && latest.runId !== current.runId) {
          const rerunRes = await requestGateway("chat.abort", { sessionKey: latest.sessionKey, runId: latest.runId }, kSendTimeoutMs);
          if (rerunRes?.aborted !== false && (!Array.isArray(rerunRes?.runIds) || rerunRes.runIds.length > 0)) {
            state.pendingAborts.delete(row.messageId);
            log("message=" + row.messageId + " from=" + sender + " run aborted: delegate " + reason);
            return;
          }
        }
        if (latest.state === "dispatched") {
          if (state.dispatchingSessions.has(latest.sessionKey)) {
            state.pendingAborts.set(row.messageId, { sender, reason });
            logger.warn("[relay] bridge deferring abort of in-flight message " + row.messageId + " in " + latest.sessionKey + " (retrying)");
            return;
          }
          let sessions;
          try {
            sessions = await readSessions();
          } catch (error) {
            state.pendingAborts.set(row.messageId, { sender, reason });
            logger.warn("[relay] bridge could not verify abort of message " + row.messageId + " in " + latest.sessionKey + " (retrying): " + (error?.message || error));
            return;
          }
          const activeIds = sessions.activeRunsBySession.get(latest.sessionKey) || [];
          if (latest.runId && activeIds.includes(latest.runId)) {
            state.pendingAborts.set(row.messageId, { sender, reason });
            logger.warn("[relay] bridge could not abort active dispatched run of message " + row.messageId + " in " + latest.sessionKey + " (retrying)");
            return;
          }
        } else if (isOriginExecutingReconciling(latest)) {
          let sessions;
          let located;
          try {
            sessions = await readSessions();
            located = await readAnswer(latest);
          } catch (error) {
            state.pendingAborts.set(row.messageId, { sender, reason });
            logger.warn("[relay] bridge could not verify abort of message " + row.messageId + " in " + latest.sessionKey + " (retrying): " + (error?.message || error));
            return;
          }
          const allActiveIds = sessions.activeRunsBySession.get(latest.sessionKey) || [];
          const otherActiveIds = allActiveIds.filter((id) => id !== latest.runId);
          if (located.stoppedAtHumanTurn === true) {
            state.pendingAborts.delete(row.messageId);
            void requestReconcile().catch(() => {});
            log("message=" + row.messageId + " from=" + sender + " run already superseded by human turn; skipped abort");
            return;
          }
          if (latest.resumedRunId && allActiveIds.includes(latest.resumedRunId)) {
            const retryRes = await requestGateway("chat.abort", { sessionKey: latest.sessionKey, runId: latest.resumedRunId }, kSendTimeoutMs);
            if (retryRes?.aborted === false || (Array.isArray(retryRes?.runIds) && retryRes.runIds.length === 0)) {
              state.pendingAborts.set(row.messageId, { sender, reason });
              logger.warn("[relay] bridge could not abort resumed run of message " + row.messageId + " in " + latest.sessionKey + " (retrying)");
              return;
            }
          } else if (located.hasRestartRecoveryAfterMarker === true || sessions.resuming.has(latest.sessionKey)) {
            if (otherActiveIds.length) {
              if (otherActiveIds.length === 1 && otherActiveIds[0] !== latest.resumedRunId) {
                store.update(latest.messageId, { resumedRunId: otherActiveIds[0] });
              }
              let anyAborted = false;
              for (const activeId of otherActiveIds) {
                const retryRes = await requestGateway("chat.abort", { sessionKey: latest.sessionKey, runId: activeId }, kSendTimeoutMs);
                if (retryRes?.aborted !== false && (!Array.isArray(retryRes?.runIds) || retryRes.runIds.length > 0)) {
                  anyAborted = true;
                }
              }
              if (!anyAborted) {
                state.pendingAborts.set(row.messageId, { sender, reason });
                logger.warn("[relay] bridge could not abort resumed run of message " + row.messageId + " in " + latest.sessionKey + " (retrying)");
                return;
              }
            } else if (sessions.running.has(latest.sessionKey) || sessions.resuming.has(latest.sessionKey)) {
              const sessionAbort = await requestGateway("chat.abort", { sessionKey: latest.sessionKey }, kSendTimeoutMs);
              if (sessionAbort?.aborted === false || (Array.isArray(sessionAbort?.runIds) && sessionAbort.runIds.length === 0)) {
                state.pendingAborts.set(row.messageId, { sender, reason });
                return;
              }
            }
          } else if (latest.runId && allActiveIds.includes(latest.runId)) {
            state.pendingAborts.set(row.messageId, { sender, reason });
            logger.warn("[relay] bridge could not abort active run of message " + row.messageId + " in " + latest.sessionKey + " (retrying)");
            return;
          }
          state.pendingAborts.delete(row.messageId);
          void requestReconcile().catch(() => {});
        }
      }
      state.pendingAborts.delete(row.messageId);
      log("message=" + row.messageId + " from=" + sender + " run aborted: delegate " + reason);
    } catch (error) {
      state.pendingAborts.set(row.messageId, { sender, reason });
      logger.warn("[relay] bridge could not abort the run of message " + row.messageId + " after the delegate was " + reason + " (retrying): " + (error?.message || error));
    }
  };

  const demoteSender = async (sender, reason = "revoked") => {
    const rows = store.demoteSender(sender);
    for (const row of rows) {
      if (row.runId && row.trust === "delegate") await abortRun(row, sender, reason);
    }
    return rows.length;
  };

  const retryPendingAborts = async () => {
    for (const [messageId, { sender, reason }] of [...state.pendingAborts]) {
      const row = store.get(messageId);
      if (!row?.runId || !["dispatched", "completing", "reconciling"].includes(row.state)) {
        state.pendingAborts.delete(messageId);
        continue;
      }
      await abortRun(row, sender, reason);
    }
  };

  // Relay runs start only while the gateway has the relay guard loaded
  // (checked over the bridge's own socket after every reconnect). Until then
  // queued messages wait; nothing is dropped. "missing": the gateway answered
  // and the guard is not active (Doctor card relay_guard_missing).
  // "unverified": the gateway did not answer the check.
  const guardReady = async () => {
    if (typeof checkGuard !== "function" || state.guard.state === "active") return true;
    const recheckMs = state.guard.state === "missing" ? kGuardRecheckMs : kGuardUnverifiedRecheckMs;
    if (state.guard.checkedAt && now() - state.guard.checkedAt < recheckMs) return false;
    const previous = state.guard.state;
    let next;
    try {
      next = (await checkGuard()) === true ? { state: "active", error: null } : { state: "missing", error: "the gateway does not list the relay-guard plugin as active" };
    } catch (error) {
      next = { state: error?.gatewayResponded === true ? "missing" : "unverified", error: String(error?.message || error).slice(0, 200) };
    }
    state.guard = { ...next, checkedAt: now() };
    if (next.state === "missing" && previous !== "missing") {
      logger.warn("[relay] bridge is holding relay messages: " + next.error + ". They run once the guard is loaded.");
    }
    if (next.state === "active" && previous === "missing") log("relay guard is loaded again; held messages run now");
    return next.state === "active";
  };

  // A delegate whose binding expired (or was otherwise lost) mid-run is
  // demoted and its run aborted here; revoke, Remove and unbind call
  // demoteSender directly. The relay guard re-checks liveness on every call
  // as well, so this only ends the turn sooner. A delegate that is no
  // longer the owner's own thread (its pin or its owner taken off the
  // deployment env, which the guard cannot read) keeps the delegate tier,
  // but its running rows lose the owner-thread stamp, so the guard holds
  // its next high-risk call for a confirmation again (GST-2323 PR3).
  const demoteLapsedDelegates = async () => {
    const rows = store.listByState(["dispatched", "completing", "reconciling"]).filter((row) => row.trust === "delegate");
    for (const sender of new Set(rows.map((row) => row.sender))) {
      let verdict;
      try {
        verdict = resolveSenderTrust(sender);
      } catch {
        continue;
      }
      // A check that could not run is not a verdict; the guard's own
      // liveness check still holds the line for that call.
      if (!verdict || verdict.reason === "remote_unavailable") continue;
      if (verdict.trust !== "delegate") {
        await demoteSender(sender, verdict.reason || "lapsed");
        continue;
      }
      for (const row of rows.filter((entry) => entry.sender === sender)) {
        const unpinned = row.pinnedBinding && (verdict.pinned !== true || (verdict.pinKey && row.keyAuth !== verdict.pinKey));
        const unattested = row.attestedOrg && verdict.attested !== true;
        if (!unpinned && !unattested) continue;
        store.update(row.messageId, { ...(unpinned ? { pinnedBinding: null } : {}), ...(unattested ? { attestedOrg: null, attestedOwner: null } : {}) });
        log("message=" + row.messageId + " from=" + sender + " owner thread ended reason=" + (unpinned ? "unpinned" : "owner_not_trusted"));
      }
    }
  };

  const pump = async () => {
    if (state.pumping || !state.running) return;
    state.pumping = true;
    try {
      await demoteLapsedDelegates();
      await retryPendingAborts();
      if (!store.listByState("queued").length || !(await guardReady())) return;
      const active = store.listByState(["dispatched", "completing", "reconciling"]);
      const queueKey = (row) => row.sender + "\u0000" + (row.lane || "");
      const busyQueues = new Set(active.map(queueKey));
      const busySessions = new Set(active.map((row) => row.sessionKey));
      // A row waiting for its background media runs nothing: it keeps its
      // own lane busy (the completion turn is still to come in that session)
      // but no run slot.
      const running = active.filter((row) => !(row.mediaWaitUntil > now()));
      const runningBySender = new Map();
      for (const row of running) runningBySender.set(row.sender, (runningBySender.get(row.sender) || 0) + 1);
      let slots = config.maxConcurrent - running.length;
      // FIFO per (sender, lane). Senders take turns: of the queue heads that
      // may run, the sender with the fewest runs going goes first, so one
      // sender's lanes cannot take every slot from the others.
      const heads = [];
      for (const row of store.listByState("queued")) {
        if (busyQueues.has(queueKey(row)) || busySessions.has(row.sessionKey)) continue;
        busyQueues.add(queueKey(row));
        busySessions.add(row.sessionKey);
        if (row.nextAttemptAt > now()) continue;
        heads.push(row);
      }
      while (slots > 0 && heads.length) {
        heads.sort((a, b) => (runningBySender.get(a.sender) || 0) - (runningBySender.get(b.sender) || 0) || a.receivedAt - b.receivedAt || a.messageId.localeCompare(b.messageId));
        const row = heads.shift();
        runningBySender.set(row.sender, (runningBySender.get(row.sender) || 0) + 1);
        slots -= 1;
        await dispatch(row);
      }
    } finally {
      state.pumping = false;
    }
  };

  // Gateway events are matched to a bridged message by run id only: an event
  // without one, or for a run the bridge did not start, is never ours (a
  // foreign run in the same session must not end a relay message). Events
  // that arrive before chat.send returns the run id are buffered per run.
  const bufferEvent = (runId, eventPayload) => {
    const sessionKey = resolveSessionKey(eventPayload.payload || {});
    if (sessionKey && !sessionKey.includes(":" + kRelaySessionPrefix) && !String(runId).startsWith("relay-") && !state.dispatchingSessions.has(sessionKey)) return;
    if (!state.bufferedEvents.has(runId) && state.bufferedEvents.size >= kMaxBufferedRuns) {
      state.bufferedEvents.delete(state.bufferedEvents.keys().next().value);
    }
    const list = state.bufferedEvents.get(runId) || [];
    if (list.length < 500) list.push(eventPayload);
    state.bufferedEvents.set(runId, list);
  };

  const endTrackedRun = (runId, tracked, finish) => {
    state.runs.delete(runId);
    if (!store.claim(tracked.messageId, ["dispatched", "reconciling"], "completing")) return;
    const row = store.get(tracked.messageId);
    void finish(row)
      .catch((error) => logger.warn("[relay] bridge could not finish message " + row.messageId + ": " + (error?.message || error)))
      .finally(() => void pump());
  };

  function handleGatewayEvent(eventPayload = {}) {
    const eventName = String(eventPayload.event || "");
    if (eventName !== "agent" && eventName !== "chat") return;
    const payload = eventPayload.payload || {};
    const runId = resolveRunId(payload);
    if (!runId) return;
    const tracked = state.runs.get(runId);
    if (!tracked) {
      if (!store.getByRunId(runId)) bufferEvent(runId, eventPayload);
      return;
    }
    if (eventName === "agent") {
      const stream = String(payload?.stream || "");
      const data = payload?.data || {};
      if (stream === "assistant") {
        const delta = data?.delta == null || data?.delta === "" ? data?.text : data?.delta;
        if (typeof delta === "string") tracked.text += delta;
        return;
      }
      if (stream === "lifecycle" && String(data?.phase || "") === "end") {
        endTrackedRun(runId, tracked, (row) => completeRun(row, tracked.text));
      }
      return;
    }
    if (String(payload?.state || "") === "error") {
      endTrackedRun(runId, tracked, (row) => finishFailed(row, "failed", "run_failed"));
    }
  }

  // A gateway restart drops the socket and every event of the runs in
  // flight: those messages are settled by reconcile() from sessions.list and
  // chat.history, never by sending them again.
  const onGatewayDisconnect = () => {
    for (const row of store.listByState("dispatched")) {
      if (!row.runId) continue;
      store.update(row.messageId, { state: "reconciling" });
    }
    // An ambiguous send that was already reconciling gets the whole grace
    // after this disconnect too (store.update stamps updatedAt). Its give-up
    // time still counts from the dispatch, so a flapping gateway cannot hold
    // it forever.
    for (const row of store.listByState("reconciling")) {
      if (row.code === "outcome_unknown") store.update(row.messageId, {});
    }
    state.runs.clear();
    state.bufferedEvents.clear();
    state.guard = { state: "unknown", checkedAt: null, error: null };
  };

  // running: a run is live in the session. resuming: the last run was cut by
  // a restart and OpenClaw's restart recovery has neither resumed nor
  // tombstoned it yet.
  const readSessions = async () => {
    const body = await requestGateway("sessions.list", { activeMinutes: 60, limit: 500, rowMode: "compact" }, kSendTimeoutMs);
    const running = new Set();
    const resuming = new Set();
    const activeRunsBySession = new Map();
    for (const session of Array.isArray(body?.sessions) ? body.sessions : []) {
      if (typeof session?.key !== "string") continue;
      if (session.hasActiveRun === true) running.add(session.key);
      else if (session.abortedLastRun === true && session.restartRecoveryStatus !== "tombstoned") resuming.add(session.key);
      const ids = Array.isArray(session.activeRunIds)
        ? session.activeRunIds.map((id) => String(id || "").trim()).filter(Boolean)
        : typeof session.activeRunId === "string" && session.activeRunId.trim()
          ? [session.activeRunId.trim()]
          : [];
      if (ids.length) activeRunsBySession.set(session.key, ids);
    }
    return { running, resuming, activeRunsBySession };
  };

  const retryReplies = async () => {
    for (const listed of store.listByState("replying")) {
      if (!store.claim(listed.messageId, "replying", "completing")) continue;
      const row = { ...listed, state: "completing" };
      let pending = null;
      try {
        pending = JSON.parse(row.pendingReply || "null");
      } catch {}
      const finalState = pending?.finalState || "unknown";
      if (!pending?.status || now() - row.receivedAt > kReplyGiveUpMs) {
        store.update(row.messageId, { state: finalState, pendingReply: null });
        logger.warn("[relay] bridge gave up on the reply to message " + row.messageId + "; it stays unanswered");
        continue;
      }
      const reply = {
        status: pending.status,
        code: pending.code || null,
        text: String(pending.text || ""),
        ...(pending.resultRef ? { resultRef: pending.resultRef, resultParts: pending.resultParts || null } : {}),
      };
      if (await settle(row, finalState, row.code, reply)) {
        log("message=" + row.messageId + " from=" + row.sender + " state=" + finalState + " (reply delivered on retry)");
      }
    }
  };

  const reconcile = async () => {
    const stalled = store
      .listByState("dispatched")
      .filter((row) => row.dispatchedAt && now() - row.dispatchedAt > kStallMs);
    for (const row of stalled) store.update(row.messageId, { state: "reconciling" });
    for (const row of store.listByState("completing")) {
      if (now() - row.updatedAt > 5 * 60 * 1000) store.update(row.messageId, { state: "reconciling" });
    }
    await retryReplies();
    const pending = store.listByState("reconciling");
    if (!pending.length) {
      state.sessionsListFailures = 0;
      state.sessionsListFailingSince = null;
      return;
    }
    for (const messageId of state.mediaReadAt.keys()) {
      if (!pending.some((row) => row.messageId === messageId)) state.mediaReadAt.delete(messageId);
    }
    // A sessions.list that keeps failing must not hold a message forever, nor
    // cut short a gateway restart: each row waits the same recovery window
    // (kRecoveryWaitMs since it began reconciling or the failures began,
    // whichever is later) or its give-up time, then gets the outcome_unknown
    // reply. The failure count is for the Relay page.
    let sessions;
    try {
      sessions = await readSessions();
      state.sessionsListFailures = 0;
      state.sessionsListFailingSince = null;
    } catch (error) {
      state.sessionsListFailures += 1;
      state.sessionsListFailingSince ??= now();
      logger.warn("[relay] bridge could not read sessions.list (" + state.sessionsListFailures + " in a row): " + (error?.message || error));
      for (const row of pending) {
        const waitingSince = Math.max(row.updatedAt, state.sessionsListFailingSince);
        if ((now() >= givenUpAt(row) || now() - waitingSince >= kRecoveryWaitMs) && store.claim(row.messageId, "reconciling", "completing")) {
          await finishFailed(row, "unknown", "outcome_unknown");
        }
      }
      return;
    }
    // Each finisher claims its row first (reconciling -> completing), so a
    // lifecycle end and this pass can never both post a reply (d2).
    const claimed = (row) => store.claim(row.messageId, "reconciling", "completing");
    for (const row of pending) {
      const givenUp = now() >= givenUpAt(row);
      const settling = now() - row.updatedAt < reconcileGraceMs;
      const readPending = row.code === "completed_read_pending";
      const running = sessions.running.has(row.sessionKey);
      const resuming = sessions.resuming.has(row.sessionKey) && now() - row.updatedAt < kRecoveryWaitMs;
      const mediaWaiting = Boolean(row.mediaWaitUntil) && !givenUp && now() < row.mediaWaitUntil;
      const mediaDue = Boolean(row.mediaWaitUntil) && now() >= row.mediaWaitUntil;
      let located = null;
      if (Boolean(row.originSessionKey) && !readPending) {
        const activeIds = sessions.activeRunsBySession.get(row.sessionKey) || [];
        if (!givenUp && row.runId && activeIds.includes(row.runId)) continue;
        try {
          located = await readAnswer(row);
        } catch {
          if (givenUp && claimed(row)) await finishFailed(row, "unknown", "outcome_unknown");
          continue;
        }
        if (!givenUp && !located.stoppedAtHumanTurn) {
          if (located.hasRestartRecoveryAfterMarker) {
            const resumedId = activeIds.find((id) => id !== row.runId) || null;
            if (resumedId && resumedId !== row.resumedRunId) {
              store.update(row.messageId, { resumedRunId: resumedId });
            }
            if (running || resuming) continue;
          } else if (resuming) {
            continue;
          } else if (running) {
            if (activeIds.length === 0 && settling) continue;
          } else if (settling) {
            continue;
          }
        }
      } else {
        if (!givenUp && !readPending && !mediaDue && (resuming || running)) continue;
        // Nothing ends here inside the settling grace, and history is not read:
        // an ambiguous send still tracked ends at its run's lifecycle end
        // (d10), and after a gateway restart OpenClaw's recovery may not have
        // marked the session resuming yet, so history would give the text
        // before a tool call. A row waiting for its media has already settled
        // and is read at most every kMediaReadMs instead.
        if (!givenUp && !readPending && settling && !mediaWaiting) continue;
        if (mediaWaiting && now() - (state.mediaReadAt.get(row.messageId) || 0) < kMediaReadMs) continue;
        try {
          if (mediaWaiting) state.mediaReadAt.set(row.messageId, now());
          located = await readAnswer(row);
        } catch {
          if (givenUp && claimed(row)) await finishFailed(row, "unknown", "outcome_unknown");
          continue;
        }
      }
      const mediaPending = Boolean(row.mediaWaitUntil) && (!located.answer || answerKeyOf(located.answerRow) === row.mediaAnswerKey);
      const ownerThread = isOwnerThreadRow(row);
      if (mediaWaiting && mediaPending && ownerThread) continue;
      if (!claimed(row)) continue;
      if (row.runId) state.runs.delete(row.runId);
      state.mediaReadAt.delete(row.messageId);
      if (located.answer && holdForMedia(row, located)) continue;
      // A thread that is no longer the owner's own gets the relay turn's own
      // answer, never the completion's (the owner-only media).
      if (row.mediaWaitUntil && !ownerThread) {
        const own = mediaPending ? located.answer : located.mediaBaseRow && located.mediaBaseRow !== located.answerRow ? String(located.mediaBaseRow.content || "").trim() : null;
        await finishAnswered(row, [own, kMediaDemotedNote].filter(Boolean).join("\n\n"), located);
      } else if (located.answer && mediaPending) await finishAnswered(row, located.answer + "\n\n" + kMediaNotReadyNote, located);
      else if (located.answer) await finishAnswered(row, located.answer, located);
      else if (row.code === "completed_read_pending" && located.markerFound) await finishAnswered(row, null, located);
      else if (row.code === "outcome_unknown" || !located.markerFound) await finishFailed(row, "unknown", "outcome_unknown");
      else await finishFailed(row, "interrupted", "run_interrupted");
    }
  };

  // One reconcile at a time, however many triggers ask for it.
  let reconcileInFlight = null;
  let lastEarlyReconcileAt = 0;
  const requestReconcile = () => {
    if (!reconcileInFlight) {
      reconcileInFlight = reconcile().finally(() => {
        reconcileInFlight = null;
      });
    }
    return reconcileInFlight;
  };

  const schedulePoll = (delay) => {
    if (!state.running) return;
    state.pollTimer = setTimer(async () => {
      state.pollTimer = null;
      try {
        await pollOnce();
        state.pollFailures = 0;
        state.lastPollAt = now();
        state.lastPollError = null;
        if (now() - lastEarlyReconcileAt >= kEarlyReconcileMs && store.listByState("reconciling").length) {
          lastEarlyReconcileAt = now();
          void requestReconcile().catch((error) => logger.warn("[relay] bridge reconcile failed: " + (error?.message || error)));
        }
        await pump();
      } catch (error) {
        state.pollFailures += 1;
        state.lastPollError = error?.code || error?.message || String(error);
      }
      schedulePoll(state.pollFailures ? Math.min(kPollBackoffMaxMs, pollMs * 2 ** state.pollFailures) : pollMs);
    }, delay);
    state.pollTimer?.unref?.();
  };

  const scheduleReconcile = () => {
    if (!state.running) return;
    state.reconcileTimer = setTimer(async () => {
      state.reconcileTimer = null;
      try {
        await requestReconcile();
        await pump();
        state.lastError = null;
      } catch (error) {
        state.lastError = error?.message || String(error);
      }
      scheduleReconcile();
    }, reconcileMs);
    state.reconcileTimer?.unref?.();
  };

  const start = () => {
    if (state.running) return;
    state.running = true;
    for (const row of store.listByState(["dispatched", "completing"])) store.update(row.messageId, { state: "reconciling" });
    schedulePoll(0);
    scheduleReconcile();
  };

  const stop = () => {
    state.running = false;
    if (state.pollTimer) clearTimer(state.pollTimer);
    if (state.reconcileTimer) clearTimer(state.reconcileTimer);
    state.pollTimer = null;
    state.reconcileTimer = null;
  };

  // failure: why the bridge is not answering relay messages right now, for
  // the Relay page; null while it works.
  const describeFailure = () => {
    if (state.pollFailures >= kFailingAfter) return "The relay engine's event feed failed " + state.pollFailures + " times in a row (" + state.lastPollError + ").";
    if (state.sessionsListFailures >= kFailingAfter) return "The gateway's session list failed " + state.sessionsListFailures + " times in a row, so running relay messages cannot be checked.";
    if (state.lastError) return "The bridge's last check failed (" + state.lastError + ").";
    return null;
  };

  const getStatus = () => ({
    running: state.running,
    failure: describeFailure(),
    sessionsListFailures: state.sessionsListFailures,
    lastPollAt: state.lastPollAt ? new Date(state.lastPollAt).toISOString() : null,
    lastPollError: state.lastPollError,
    pollFailures: state.pollFailures,
    cursor: store.getCursor(),
    counts: store.counts(),
    maxConcurrent: config.maxConcurrent,
    hourlyCap: config.hourlyCap,
    guard: { state: state.guard.state, checkedAt: state.guard.checkedAt ? new Date(state.guard.checkedAt).toISOString() : null },
  });

  return {
    start,
    stop,
    getStatus,
    handleGatewayEvent,
    onGatewayDisconnect,
    demoteSender,
    _internal: { pollOnce, pump, reconcile: requestReconcile, routeEvent, inbound },
  };
};

module.exports = {
  createRelayBridge,
  classifyLongReply,
  buildInjectedMessage,
  findAnswerInHistory,
  locateAnswerInHistory,
  stripHostNotices,
  isSilentRelayAnswer,
  isValidOriginSessionKey,
  originKindForSession,
  relaySessionKey,
  relayMarker,
  splitResult,
  kHopLimit,
  kResultPartChars,
  kRelaySessionPrefix,
  kLaneSessionInfix,
};
