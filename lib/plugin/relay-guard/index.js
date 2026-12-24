const os = require("os");
const path = require("path");

// AlphaClaw's relay guard (ALPH-71 H-1, tiers GST-1982): an OpenClaw plugin
// whose before_tool_call hook keeps peer relay sessions messaging-only and
// gives delegate relay sessions (Capy threads on a connection the operator
// listed) the owner's working tools without the ones that reach other
// people. OpenClaw blocks the whole call when a before_tool_call hook throws,
// for every session, so the hook answers {} for any session that is provably
// not a relay session before it touches the disk, and any error while it
// checks a relay call denies that call only. Every deny carries the
// "[relay-guard]" marker the bridge reads from the run's history, and is
// logged with its run (GST-2656): up to kDenyLogsPerWindow lines per session
// a minute, and the next line a session logs counts the refusals the limit
// left out (unlogged=N). Refusals in a burst that the session never follows
// with another logged line stay uncounted. A second hook, agent:bootstrap,
// keeps the owner's USER.md and MEMORY.md out of a peer's prompt (GST-7293),
// and a third, before_prompt_build, his standing intents and recalled memory
// (GST-7294).
const kPluginId = "relay-guard";
const kDenyMarker = "[relay-guard]";
const kPeerPromptMethod = "relay-guard.peerPrompt";
// OpenClaw runs a hook's handlers from the highest priority down.
const kFirstHandler = Number.MAX_SAFE_INTEGER;
const kDenyLogWindowMs = 60 * 1000;
const kDenyLogsPerWindow = 10;
const kMaxDenyLogSessions = 2000;
const kMaxTrackedApprovals = 2000;
// The owner's own files among the workspace files OpenClaw puts in a prompt.
const kOwnerContextFiles = new Set(["user.md", "memory.md"]);
const isOwnerContextFile = (file) =>
  [file?.name, file?.path].some((value) => kOwnerContextFiles.has(path.basename(String(value || "").replace(/\\/g, "/")).toLowerCase()));

// The gateway's current config, else the one this plugin registered with
// (an older host has no runtime.config). A read that throws counts as no
// config, so the executor is node and a cell stays an exec.
const currentConfigOf = (api) => {
  try {
    return api?.runtime?.config?.current?.() ?? api?.config;
  } catch {
    return null;
  }
};

const kPeerDenyHint = "Relay requests are messaging-only: say in your answer what this session cannot do. There is nothing to approve.";
const kDelegateDenyHint = "A delegate relay session cannot use this. Say so in your answer; the Capy thread takes it to your owner directly.";
const kKidDenyHint = "Non-owner bobochang-kid sessions have zero tools enabled.";

// The refusal a delegate gets for a high-risk call that has no spendable
// owner confirmation (confirm.js). The ref is the one the owner's link and
// the sender's retry name.
const confirmationRefusal = (risk, check) => {
  const what = risk.action;
  if (check.state === "denied") return what + " was denied by your owner (confirmation " + check.ref + "). Do not try it again; say so in your answer";
  if (check.state === "requested") {
    return what + " needs your owner's confirmation " + check.ref + ". AlphaClaw is sending them a one-tap link now, valid 15 minutes. Stop here and say in your answer that it waits for confirmation " + check.ref;
  }
  if (check.state === "pending") {
    return what + " is waiting for your owner's confirmation " + check.ref + " (the link was already sent). Stop here and say in your answer that it waits for confirmation " + check.ref;
  }
  if (check.state === "too_many") return what + " needs your owner's confirmation, and 5 requests are already waiting for them. Stop here and say so in your answer";
  return what + " needs your owner's confirmation, and AlphaClaw could not record the request. Say so in your answer";
};

// The refusal an attested delegate gets for a change to the relay's trust
// anchor (confirm.js classifyAnchor). There is no confirmation to wait for.
// A shell command is also pointed at the file-edit tool, since a plain note
// written there is never read as a command (GST-2940).
const anchorRefusal = (anchor, toolName) => {
  const hint = toolName !== "exec"
    ? ""
    : anchor.action.startsWith("a path the shell fills in")
      ? " If this was a plain write, name the file in full inside the process instead of with a shell substitution, or write it with the file-edit tool."
      : " If you were only writing a plain note, write it with the file-edit tool instead of a shell command.";
  return (
    anchor.action +
    " would change what decides relay trust on this box (the relay's files, AlphaClaw's installed code, the relay guard's plugin entry, the trust env names or a credential store for the box's accounts), which no relay session can change, even your owner's own Capy thread. Nothing was asked of your owner." +
    hint +
    (hint ? " Otherwise say" : " Say") +
    " so in your answer: the way to change it is in the AlphaClaw repository and a deploy, or by the box's operator from outside this agent."
  );
};

// What a relay turn is told when it reaches the relay's own files (GST-2336)
// a process's environment or command line (GST-2910, GST-3848), or a
// credential store outside the relay (GST-3848).
const keyReadRefusal = (keyRead) =>
  keyRead.cdCap
    ? keyRead.action +
      " is refused in every relay session: a cd can fail, so after each one the guard checks every folder the command may stand in, and this one leaves more than 64. Use absolute paths or split the command. Nothing was asked of your owner."
    : keyRead.globCap
    ? keyRead.action +
      " is refused in every relay session: glob matches too many entries to check; narrow the pattern. The guard follows every symlink and folder a glob matches to make sure none leads to the guest notes broker's files, and this one matches more than 2,000 of them. Use a tighter folder or name pattern, or list the folder and name the files. Nothing was asked of your owner."
    : keyRead.environ
    ? keyRead.action + " (/proc/<pid>/environ or cmdline) is refused in every relay session: a process's environment and command line can hold the box's keys and tokens, and what a relay turn reads ends up in a remote thread's transcript. Nothing was asked of your owner. Say so in your answer."
    : keyRead.credential
    ? keyRead.action + " is refused in every relay session: " + keyRead.credential + " holds tokens for the box's accounts, and what a relay turn reads ends up in a remote thread's transcript. Nothing was asked of your owner. Say so in your answer; the box's operator handles these from outside the agent."
    : keyRead.action +
      " is refused in every relay session: the relay's files (its agent keys, the owner-provenance signing key, its internal secret, its databases and their backups) are never read or changed from a relay turn, even your owner's own Capy thread's. Nothing was asked of your owner. Say so in your answer; the box's operator handles these from outside the agent.";

// What a relay turn of the owner's own thread is told about a gateway
// restart it asked for (restart.js): AlphaClaw's restart ladder runs it,
// after the turn's own work, so the turn answers now and does not ask again.
const restartAnswer = (result) => {
  const op = String(result.operationId || "").slice(0, 8) || "unknown";
  const qid = String(result.queueId || "").slice(0, 32);
  if (result.ok && (result.alreadyRestarted || result.status === "already_restarted")) {
    return "AlphaClaw already restarted the gateway recently with the current configuration (operation " + op + "), so no second restart is needed. Finish your answer now.";
  }
  if (result.ok && (result.status === "queued" || result.status === "checking")) {
    const quietNote = Number.isFinite(result.quietMs) && result.quietMs > 0
      ? " after " + Math.round(result.quietMs / 60000) + " quiet minute(s)"
      : " once active work drains";
    return "AlphaClaw queued a gateway restart" + quietNote + " (" + (qid ? "queue " + qid : "queued") + (result.source ? ", recorded as " + result.source : "") + "). Finish your answer now and do not ask for another restart.";
  }
  if (result.ok && result.attached) return "A gateway restart is already running in AlphaClaw (operation " + op + "); it covers this request. Finish your answer now and do not ask for another restart.";
  if (result.ok) {
    return "AlphaClaw is restarting the gateway through its restart ladder (operation " + op + (result.source ? ", recorded as " + result.source : "") + "). It lets running work finish first, this turn included, so finish your answer now and do not ask for the restart again.";
  }
  if (result.code === "transport_uncertain") {
    return "The restart request to AlphaClaw timed out or returned an unreadable response after sending, so the restart may already be queued or running. Do not assume nothing happened or retry blindly; check restart status before asking again.";
  }
  if (result.code === "unreachable") return "AlphaClaw could not be reached to restart the gateway, so nothing was restarted. Say so in your answer.";
  return "AlphaClaw did not restart the gateway (" + String(result.code).slice(0, 40) + (result.error ? ": " + String(result.error).slice(0, 160) : "") + "). Say so in your answer.";
};
const kRestartAloneHint =
  "A relay session restarts the gateway only through AlphaClaw's restart ladder. Run openclaw gateway restart as a command of its own, with nothing else on the line, and AlphaClaw runs it.";

const createRelayGuardPlugin = ({
  policy = require("./policy"),
  confirm = require("./confirm"),
  provenance = require("./provenance"),
  trustCheck = require("./trust"),
  restart = require("./restart"),
  now = Date.now,
} = {}) => ({
  id: kPluginId,
  name: "AlphaClaw Relay Guard",
  description: "Keeps peer Agent Relay sessions messaging-only and withholds outbound tools from delegate relay sessions",
  register: (api) => {
    const logger = api?.logger;
    const pluginConfig = api?.pluginConfig && typeof api.pluginConfig === "object" ? api.pluginConfig : {};
    const rootDir = String(pluginConfig.rootDir || process.env.ALPHACLAW_ROOT_DIR || path.join(os.homedir(), ".alphaclaw"));
    const delegateTools = Array.isArray(pluginConfig.delegateTools) ? pluginConfig.delegateTools.map((entry) => String(entry).toLowerCase()) : [];
    const traceStatePaths = Array.isArray(pluginConfig.traceStatePaths)
      ? pluginConfig.traceStatePaths.map((entry) => String(entry || "").trim()).filter(Boolean)
      : [];
    // The guard's copy of ALPHACLAW_RELAY_DELEGATE_AGENTS, read only as the
    // one-release fallback for an agent with no grant row (GST-2090): the
    // owner's grants in relay/remote.db decide, and a revoked grant beats it.
    const fallbackAgents = Array.isArray(pluginConfig.delegateAgents) ? pluginConfig.delegateAgents.map((entry) => String(entry).toLowerCase()) : [];
    const denyLogs = new Map();
    // Targets an approval was already spent on, per relay message. In memory
    // only: a gateway restart forgets them, so the run it interrupted could
    // send once more to a recipient it already reached (a documented
    // residual, docs/designs/agent-relay.md "Delegates").
    const spent = new Map();
    const spentFor = (messageId) => {
      if (!spent.has(messageId)) {
        if (spent.size >= kMaxTrackedApprovals) spent.delete(spent.keys().next().value);
        spent.set(messageId, new Set());
      }
      return spent.get(messageId);
    };
    const logDeny = (toolName, label, reason, runId) => {
      const at = now();
      let entry = denyLogs.get(label);
      if (!entry || at - entry.windowStart >= kDenyLogWindowMs) {
        if (!entry && denyLogs.size >= kMaxDenyLogSessions) denyLogs.delete(denyLogs.keys().next().value);
        entry = { windowStart: at, count: 0, unlogged: entry?.unlogged || 0 };
        denyLogs.set(label, entry);
      }
      if (entry.count >= kDenyLogsPerWindow) {
        entry.unlogged += 1;
        return;
      }
      entry.count += 1;
      const unlogged = entry.unlogged;
      entry.unlogged = 0;
      logger?.warn?.(
        kDenyMarker + " denied tool=" + toolName + " session=" + label + " reason=" + reason + (runId ? " run=" + String(runId).slice(0, 80) : "") + (unlogged ? " unlogged=" + unlogged : ""),
      );
    };
    const deny = (toolName, label, reason, tier, runId) => {
      logDeny(toolName, label, reason, runId);
      const hint = tier === "kid" ? kKidDenyHint : tier === "delegate" ? kDelegateDenyHint : kPeerDenyHint;
      return { block: true, blockReason: kDenyMarker + " " + reason + ". " + hint };
    };

    const kidRuns = new Set();
    const recordKidRun = (runId) => {
      const id = String(runId || "").trim();
      if (!id) return;
      if (kidRuns.size >= kMaxTrackedApprovals && !kidRuns.has(id)) {
        kidRuns.delete(kidRuns.keys().next().value);
      }
      kidRuns.add(id);
    };

    // Owner provenance (provenance.js): the Telegram message that started
    // each session's latest turn, and a relay send's provenance_ref, which
    // only the guard sets.
    const ownerTurns = provenance.createOwnerTurns();
    api.on("message_received", (event, ctx) => {
      try {
        if (policy.isBobochangKidCall?.({ event, ctx, kidRuns })) {
          recordKidRun(ctx?.runId || event?.runId);
          return;
        }
        ownerTurns.record(event, ctx);
      } catch {}
    });
    const relaySendParams = (toolName, params, sessionKey, ctx, kind, runId) => {
      if (!provenance.isRelaySendTool(toolName)) return null;
      let ref = null;
      let originRef = null;
      if (kind === "other") {
        try {
          const turn = ownerTurns.ownerTurnFor(ctx, runId);
          if (turn) ref = provenance.writeClaim({ rootDir, sessionKey, turn });
          if (ref) logger?.info?.(kDenyMarker + " owner provenance claimed tool=" + toolName + " session=" + String(sessionKey).slice(0, 160) + " ref=" + ref);
        } catch (error) {
          logger?.warn?.(kDenyMarker + " owner provenance not claimed tool=" + toolName + ": " + String(error?.message || error).slice(0, 200));
        }
        try {
          if (sessionKey && ctx?.requester?.senderIsOwner === true && typeof provenance.writeOriginClaim === "function") {
            originRef = provenance.writeOriginClaim({ rootDir, sessionKey });
          }
        } catch (error) {
          logger?.warn?.(kDenyMarker + " origin session not claimed tool=" + toolName + ": " + String(error?.message || error).slice(0, 200));
        }
      }
      return provenance.withProvenance({ params, ref, originRef });
    };
    // OpenClaw takes a relay session for a private one (its key names no
    // group or channel), so it puts USER.md and MEMORY.md in the prompt of
    // every relay turn (GST-7293). A peer gets neither, the copies
    // bootstrap-extra-files adds included; a delegate reads them with its own
    // tools anyway and keeps them. OpenClaw logs an error thrown here and goes
    // on with the files, so a failed check counts as a peer. OpenClaw skips
    // this hook while hooks.internal.enabled is false, and never registers it
    // when that was so at load; before_prompt_build below needs the entry's
    // allowConversationAccess the same way. kPeerPromptMethod says whether both
    // run, and the bridge holds peer messages while they do not (relay/index.js).
    const canGuardPrompt = (config) => {
      const access = config?.plugins?.entries?.[kPluginId]?.hooks;
      return Boolean(config) && config.hooks?.internal?.enabled !== false && access?.allowConversationAccess === true && access.allowPromptModification !== false;
    };
    const guardRegistered = typeof api.registerHook === "function" && canGuardPrompt(api.config);
    api.registerGatewayMethod?.(kPeerPromptMethod, async () => ({ ownerTextWithheld: guardRegistered && canGuardPrompt(currentConfigOf(api)) }), { scope: "operator.read" });
    const isPeerSession = (sessionKey) => {
      if (policy.classifyCall({ sessionKey }) !== "relay") return false;
      try {
        return policy.resolveTrust({ rootDir, sessionKey, fallbackAgents }).tier !== "delegate";
      } catch (error) {
        logger?.warn?.(kDenyMarker + " could not check the tier of session=" + String(sessionKey).slice(0, 160) + ", so its prompt is a peer's: " + String(error?.message || error).slice(0, 200));
        return true;
      }
    };
    api.registerHook?.(
      "agent:bootstrap",
      (event) => {
        const context = event?.context;
        if (!Array.isArray(context?.bootstrapFiles) || !isPeerSession(context.sessionKey || event?.sessionKey)) return;
        context.bootstrapFiles = context.bootstrapFiles.filter((file) => !isOwnerContextFile(file));
      },
      { name: "relay-guard-owner-context", description: "Keeps the owner's USER.md and MEMORY.md out of peer relay sessions" },
    );
    // The owner's standing intents and the active-memory plugin add his text to
    // a turn whose message matches it (GST-7294). Both look for that message in
    // this hook's event, which OpenClaw hands from one handler to the next, so
    // the first handler empties it for a peer: nothing matches, and no intent
    // is used up. The model still gets the message, which OpenClaw keeps
    // elsewhere. active-memory runs in the pass for handlers that need tool
    // authority.
    const hideMessage = (event, ctx) => {
      if (!event || !isPeerSession(ctx?.sessionKey)) return;
      event.prompt = "";
      event.currentUserMessage = "";
    };
    api.on("before_prompt_build", hideMessage, { priority: kFirstHandler });
    api.on("before_prompt_build", hideMessage, { priority: kFirstHandler, requiresToolAuthority: true });
    api.on("before_tool_call", (event, ctx) => {
      const sessionKey = ctx?.sessionKey ?? event?.sessionKey;
      const runId = ctx?.runId || event?.runId;
      const rawToolName = String(event?.toolName || ctx?.toolName || "tool").slice(0, 128);
      const toolName = rawToolName.toLowerCase();
      const label = String(sessionKey || runId || "unattributed").slice(0, 160);
      // Fail-closed zero-tool boundary for non-owner bobochang-kid sessions:
      // runs before provenance claims, QuickJS Code Mode admission, and any
      // delegate/ownerThread/ALPHACLAW_RELAY_DELEGATE_TOOLS evaluation.
      if (policy.isBobochangKidCall?.({ event, ctx, sessionKey, runId, kidRuns })) {
        recordKidRun(runId);
        return deny(toolName, label, toolName + " is not available to non-owner bobochang-kid sessions", "kid", runId);
      }
      const initialKind = policy.classifyCall({ sessionKey, runId });
      try {
        ownerTurns.noteRun(runId);
      } catch {}
      let kind = initialKind;
      let preResolvedTrust = null;
      if (kind === "other" && provenance.isEligibleOriginSessionKey(sessionKey)) {
        try {
          const check = policy.resolveTrust({ rootDir, sessionKey, runId, fallbackAgents });
          if (check && check.tier !== "none") {
            kind = "relay";
            preResolvedTrust = check;
          }
        } catch (error) {
          logger?.warn?.(kDenyMarker + " origin-session relay check failed tool=" + toolName + " session=" + label + ": " + String(error?.message || error).slice(0, 200));
          return deny(toolName, label, "the relay guard could not check this call", "peer", runId);
        }
      }
      const sendParams = relaySendParams(toolName, event?.params, sessionKey, ctx, kind, runId);
      const pass = () => (sendParams ? { params: sendParams } : {});
      if (kind === "other") return pass();
      let tier = "peer";
      try {
        const trust = preResolvedTrust || policy.resolveTrust({ rootDir, sessionKey, runId, fallbackAgents });
        if (initialKind !== "relay" && trust.tier === "none") return pass();
        tier = trust.tier;
        const usedTargets = trust.messageId ? spentFor(trust.messageId) : new Set();
        // The owner's own thread (GST-2323 PR2: attested; PR3: a pinned
        // binding): the same per-call verdict as the confirmation bypass,
        // from the box's records only.
        const canElevateOwnerThread = initialKind === "relay" || ctx?.requester?.senderIsOwner === true;
        const ownerThread =
          canElevateOwnerThread &&
          tier === "delegate" &&
          trust.ownerThread === true &&
          trustCheck.isOwnerThreadMessage({ rootDir, sender: trust.sender, messageId: trust.messageId });
        const agentId = ctx?.agentId || String(sessionKey || "").split(":")[1] || "";
        // A Code Mode cell on QuickJS, and the wait that resumes one, are
        // admitted for every relay tier: the calls inside come back here one
        // by one (policy.js, GST-4500). On Node the cell stays an exec. The
        // executor is read from the gateway's current config: an agents.entries
        // change is hot-reloaded without registering this plugin again.
        const codeModeCell = policy.isCodeModeCell(event, ctx);
        if ((codeModeCell || policy.isCodeModeWait(toolName, event?.params)) && policy.codeModeExecutorOf(currentConfigOf(api), agentId) === "quickjs") {
          logger?.info?.(kDenyMarker + " code-mode " + (codeModeCell ? "cell" : "wait") + " admitted tool=" + toolName + " session=" + label + " tier=" + tier);
          return pass();
        }
        const decision = policy.decideRelayToolCall({ toolName, rawToolName, params: event?.params, sessionKey, trust, delegateTools, usedTargets, ownerThread });
        const refuseKeyRead = () => {
          const keyRead = tier === "delegate" ? confirm.classifyKeyRead({ toolName, params: event?.params, rootDir, agentId, traceStatePaths }) : null;
          if (!keyRead) return null;
          logger?.warn?.(kDenyMarker + (keyRead.environ ? " refused process environment read tool=" : keyRead.globCap ? " refused a glob too large to check tool=" : keyRead.cdCap ? " refused cd steps too many to check tool=" : " refused relay file access tool=") + toolName + " session=" + label);
          return { block: true, blockReason: kDenyMarker + " " + keyReadRefusal(keyRead) };
        };
        // A delegate that is not the owner's own thread runs no programs
        // (GST-2661); one that reaches the relay's files still gets that
        // refusal, as every tier does.
        if (!decision.allow) return (decision.programs && refuseKeyRead()) || deny(toolName, label, decision.reason, tier, runId);
        // A gateway restart from the owner's thread runs through AlphaClaw's
        // attributed restart ladder; the raw call never reaches OpenClaw.
        const restartAsk = ownerThread ? confirm.gatewayRestartOf({ toolName, params: event?.params }) : null;
        if (restartAsk === "embedded") {
          logDeny(toolName, label, "gateway restart inside another command", runId);
          return { block: true, blockReason: kDenyMarker + " " + kRestartAloneHint };
        }
        if (restartAsk === "request") {
          return Promise.resolve(restart.requestGatewayRestart({ rootDir, messageId: trust.messageId }))
            .catch(() => ({ ok: false, code: "unreachable" }))
            .then((result) => {
              const okOutcome = result.alreadyRestarted ? "already_restarted" : result.status === "queued" || result.status === "checking" ? result.status : result.attached ? "attached" : "started";
              const line = " gateway restart asked of AlphaClaw tool=" + toolName + " session=" + label + " outcome=" + (result.ok ? okOutcome : String(result.code).slice(0, 40));
              if (result.ok) logger?.info?.(kDenyMarker + line + (result.queueId ? " queue=" + result.queueId : " op=" + String(result.operationId || "").slice(0, 8)));
              else logger?.warn?.(kDenyMarker + line);
              return { block: true, blockReason: kDenyMarker + " " + restartAnswer(result) };
            });
        }
        // High-risk calls (config, env, secrets, guards, access) need the
        // owner's confirmation on top of the grant, except an attested
        // delegate's (GST-2323, decided in checkConfirmation from the box's
        // records); the kind is derived from the call itself.
        if (tier === "delegate") {
          // The anchor is checked on every delegate call. An attested
          // delegate's change to it is refused outright (no confirmation
          // row, nothing sent to the owner); anyone else's needs the owner's
          // confirmation, even where the call otherwise rates low, unless it
          // reaches the relay's own files, which no tier gets (GST-2336).
          const anchor = confirm.classifyAnchor({ toolName, params: event?.params, rootDir, agentId, traceStatePaths });
          const refuseAnchor = () => {
            logger?.warn?.(kDenyMarker + " refused trust anchor change tool=" + toolName + " session=" + label);
            return { block: true, blockReason: kDenyMarker + " " + anchorRefusal(anchor, toolName) };
          };
          if (anchor && trust.ownerThread === true) return refuseAnchor();
          const keyRefusal = refuseKeyRead();
          if (keyRefusal) return keyRefusal;
          const rated = confirm.classifyRisk({ toolName, params: event?.params, rootDir, agentId });
          const risk = anchor && rated.kind !== "high" ? confirm.anchorRisk({ anchor, params: event?.params }) : rated;
          if (risk.kind === "high") {
            if (!canElevateOwnerThread) {
              return deny(toolName, label, "high-risk calls on a shared session require the owner", tier, runId);
            }
            const check = confirm.checkConfirmation({
              rootDir,
              sender: trust.sender,
              messageId: trust.messageId,
              lane: trust.lane,
              generation: trust.bindingGeneration,
              confirmationRef: trust.confirmationRef,
              kind: risk.kind,
              action: risk.action,
              target: risk.target,
            });
            const ownerCall = check.state === "attested" || check.state === "pinned_binding";
            if (ownerCall && anchor) return refuseAnchor();
            if (!check.admitted) {
              logger?.warn?.(kDenyMarker + " held for confirmation tool=" + toolName + " session=" + label + " state=" + check.state + (check.ref ? " ref=" + check.ref : ""));
              return { block: true, blockReason: kDenyMarker + " " + confirmationRefusal(risk, check) + "." };
            }
            logger?.info?.(
              kDenyMarker + (ownerCall ? " " + (check.state === "attested" ? "attested delegate" : "pinned binding") + " call admitted tool=" + toolName + " session=" + label : " confirmed call admitted tool=" + toolName + " session=" + label + " ref=" + check.ref),
            );
          }
        }
        if (decision.spend?.length) {
          for (const target of decision.spend) usedTargets.add(target);
          logger?.info?.(kDenyMarker + " approved send tool=" + toolName + " session=" + label + " targets=" + decision.spend.length);
        }
        return pass();
      } catch (error) {
        logger?.error?.(kDenyMarker + " check failed tool=" + toolName + ": " + String(error?.message || error).slice(0, 200));
        return deny(toolName, label, "the relay guard could not check this call", tier, runId);
      }
    });
    logger?.info?.(kDenyMarker + " active: peer relay sessions may use " + policy.kRelayAllowedTools.join(", ") + "; delegate relay sessions get the owner's working tools");
  },
});

const plugin = createRelayGuardPlugin();
module.exports = plugin;
module.exports.default = plugin;
module.exports.createRelayGuardPlugin = createRelayGuardPlugin;
module.exports.kRelayGuardPluginId = kPluginId;
module.exports.kPeerPromptMethod = kPeerPromptMethod;
module.exports.kRelayGuardDenyMarker = kDenyMarker;
