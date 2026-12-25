const { noteStep } = require("../../main-thread-stall");
const crypto = require("crypto");
const path = require("path");
const { buildHistoryMessages, cutHistoryMessageId, readWholeHistoryText } = require("../../chat/history");
const { kMaxLongTextChars } = require("../mcp-tools");
const { openArchiveStore, kOnlyChecked } = require("./store");
const { clearPageFiles, createGbrainRunner, resolveGbrainBin } = require("./gbrain");
const { maskMessages, ownWordsOn, byTime, digestPart, digestSource, listSources, toEntry, renderPage, comparePage, planParts, partBytes, kPartMaxBytes, hashPage, conversationSlug, partSlug } = require("./render");
const { findSecretResidue } = require("./privacy");
const { openCopies } = require("./copies");
const { proofOf, proofOfRow, isProven, heldEntries, hadEveryBlock, isCutInHead, hasHeadOf, isCutCopy, hadUpTo, keyOf } = require("./held");
const { kRelaySessionPrefix } = require("../constants");

// Relay brain archive (ALPH-68 PR3): every relay DM conversation, with the
// box agent's session work, saved as a gbrain page in the "relay" source.
//
//   timer (30 s, one tick at a time)
//     -> gbrain present and the relay source exists, not federated
//        (checked, never created: GBRA-295 owns the source)
//     -> scan: conversations whose engine mark or bridge state moved are due
//     -> due 2 min after their last change (15 min at most while busy)
//     -> render (masked, private classes withheld) -> unchanged hash: skip
//     -> a write that was still open: read back before anything else
//     -> one serial gbrain put per part page, 2 s apart
//          0 committed · 10 pending: poll write-request, never resubmit
//          3 stop: parked until a person presses Retry
//          75 / retryable 1 (queue_capacity, lock busy): backoff, same request
//          revision_required: re-read the page's revision, write once
//          revision_conflict: parked (the page changed in the brain), unless
//          the change is an earlier write of this box
//     -> one gbrain git commit-push per batch for the committed pages
//
// The bridge never waits on any of it: the archive only reads the engine,
// the bridge's store and the session, on its own timer.
const kTickMs = 30 * 1000;
const kFirstTickMs = 15 * 1000;
const kDebounceMs = 2 * 60 * 1000;
const kBusyCapMs = 15 * 60 * 1000;
const kBackoffMinMs = 60 * 1000;
const kBackoffMaxMs = 6 * 60 * 60 * 1000;
const kPendingPollMinMs = 2 * 1000;
const kPendingPollMaxMs = 5 * 60 * 1000;
const kUnavailableRecheckMs = 10 * 60 * 1000;
const kReadyRecheckMs = 60 * 60 * 1000;
const kRevisitWindowMs = 24 * 60 * 60 * 1000;
const kRevisitEveryMs = 60 * 60 * 1000;
const kBatchMax = 10;
const kWriteGapMs = 2000;
const kMaxReplans = 8;
const kMaxCleanings = 5;
const kDefaultPeerDailyBytes = 8 * 1024 * 1024;
const kDefaultPeerTotalBytes = 512 * 1024 * 1024;
const kDayMs = 24 * 60 * 60 * 1000;
const kCommitBatchMax = 100;
const kTranscriptPageSize = 50;
const kTranscriptPagesMax = 400;
const kHistoryPageSize = 1000;
const kHistoryPagesMax = 20;
const kHistoryTimeoutMs = 30 * 1000;
// AlphaClaw answers /health on the thread the archive runs on, and Render
// restarts a service whose check takes 5 s. A pass over a long conversation
// is seconds of work, so it gives the event loop a turn every kSliceMs.
const kSliceMs = 25;
// A saved page stays in the brain, so nothing is saved while a store of
// OpenClaw's secrets cannot be read. A locked database is usually free again
// within seconds; otherwise the next tick tries again, and the conversations
// that wait are kept as masked copies (copies.js).
const kSecretsReadTries = 5;
const kSecretsRetryGapMs = 2000;
const kCopyBatch = 100;
const kMaxResends = 2;
const kMaxEarlierRequests = 10;
// The saved hash of a page that lacks messages, or that a write of this box
// may have replaced: no render equals it, so the page is sent again.
const kUnknownPage = "unknown";
const kCopySweepEveryMs = 60 * 60 * 1000;
const kRetryableCodes = new Set(["queue_capacity", "write_pending", "lock_busy", "commit_lock_busy", "writer_busy", "pglite_busy", "maintenance_lock_busy"]);

const createSlicer = (giveTurn) => {
  let startedAt = performance.now();
  return async () => {
    if (performance.now() - startedAt < kSliceMs) return;
    await giveTurn();
    startedAt = performance.now();
  };
};

const describeRun = (result) => {
  if (result.spawnError) return "spawn " + result.spawnError;
  if (result.timedOut) return "timed out";
  return "exit " + result.exitCode + (result.json?.code ? " " + result.json.code : "");
};

const resultCode = (json) => String(json?.code || json?.write_error || json?.error || "").trim() || null;

// One gbrain run, in AlphaClaw's words.
const classifyWrite = (result) => {
  if (result.spawnError === "ENOENT" || result.spawnError === "EACCES") return { kind: "missing" };
  if (result.spawnError === "page_file_failed") return { kind: "busy", code: "gbrain_failed", sameRequest: true };
  if (result.spawnError || result.timedOut || result.exitCode === null) return { kind: "busy", code: "gbrain_failed", sameRequest: true, ambiguous: true };
  const json = result.json || {};
  const state = String(json.state || json.write_request?.state || "");
  if (result.exitCode === 0) {
    if (state === "queued" || state === "running" || state === "pending") return { kind: "pending", retryAfterMs: json.retry_after_ms };
    if (state === "conflict" || state === "failed" || state === "cancelled") return classifyFailure(json);
    return { kind: "committed", revision: json.revision || json.outcome?.revision || json.write_request?.revision || null };
  }
  if (result.exitCode === 10) return { kind: "pending", retryAfterMs: json.retry_after_ms ?? json.write_request?.retry_after_ms };
  if (result.exitCode === 3) return { kind: "stop", code: "gbrain_stopped" };
  if (result.exitCode === 75) return { kind: "busy", code: "gbrain_busy", sameRequest: true };
  if (result.exitCode === 124) return { kind: "busy", code: "gbrain_failed", sameRequest: true, ambiguous: true };
  if (result.exitCode === 1) return classifyFailure(json);
  return { kind: "failed", code: "gbrain_failed", sameRequest: false };
};

const classifyFailure = (json) => {
  const code = resultCode(json);
  if (code === "revision_required") return { kind: "revision_required" };
  if (code === "revision_conflict") return { kind: "revision_conflict" };
  if (json?.retryable === true || kRetryableCodes.has(code)) return { kind: "busy", code: "gbrain_busy", sameRequest: true, gbrainCode: code };
  return { kind: "failed", code: "gbrain_failed", sameRequest: false, gbrainCode: code };
};

const createRelayBrainArchive = ({
  config,
  paths,
  engine,
  getAuth,
  conversations,
  getBridgeStore = () => null,
  requestGateway = null,
  resolveAgentId = () => "main",
  maskText,
  collectSecrets = () => [],
  runner = null,
  env = process.env,
  fsModule = undefined,
  wrapperPath = undefined,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  logger = console,
}) => {
  const enabled = config.brainMode !== "off";
  const peerDailyBytes = config.brainPeerDailyBytes || kDefaultPeerDailyBytes;
  const peerTotalBytes = config.brainPeerTotalBytes || kDefaultPeerTotalBytes;
  // The wrapper is resolved again on every availability check: a box's boot
  // scripts can write /usr/local/bin/gbrain after AlphaClaw starts.
  let gbrain = runner;
  let gbrainBin = null;
  const resolveRunner = () => {
    if (runner) return runner;
    const bin = resolveGbrainBin({ configured: config.brainBin, ...(fsModule ? { fsModule } : {}), ...(wrapperPath ? { wrapperPath } : {}) });
    if (bin !== gbrainBin) {
      gbrainBin = bin;
      gbrain = bin ? createGbrainRunner({ bin, env, pageDir: path.dirname(paths.archiveDb) }) : null;
    }
    return gbrain;
  };
  const state = {
    phase: enabled ? "checking" : "off",
    code: null,
    checkout: null,
    checkedAt: 0,
    lastSavedAt: null,
    lastError: null,
    lastCommitAt: null,
    commitError: null,
    commitRetryAt: 0,
    commitAttempts: 0,
    commitStopped: false,
    running: false,
    timer: null,
    stopped: false,
    inTurn: false,
    stopLater: null,
    store: null,
    lastScanError: null,
    // Conversations to look at once after a start (scan).
    unchecked: null,
    parkedCut: null,
  };

  const log = (line) => logger.log("[relay-archive] " + line);
  const warn = (line) => logger.warn("[relay-archive] " + line);
  const cutAnswersWarned = new Set();
  const tail = (text) => String(maskText(String(text || "")) || "").trim().split("\n").slice(-3).join(" | ").slice(-300);
  const store = () => {
    if (!state.store) {
      state.store = openArchiveStore({ dbPath: paths.archiveDb, now });
      clearPageFiles(path.dirname(paths.archiveDb));
    }
    return state.store;
  };
  // A pass gives the event loop turns in the middle of its work. A stop() that
  // comes in one of them is carried out when the pass next waits for something
  // (gbrain, the relay, the gap between writes) or ends: exactly where it
  // would land if the pass gave no turns. So a page the pass is making is
  // still sent, and the pass does not go on to the one after it. AlphaClaw
  // only stops the archive when it shuts down, after its server has closed,
  // so from then on the pass gives no more turns: the page is on its way
  // before the process can exit.
  const giveTurn = async () => {
    if (state.stopLater) return;
    state.inTurn = true;
    await new Promise((resolve) => setImmediate(resolve));
    state.inTurn = false;
  };
  const closeNow = () => {
    state.stopped = true;
    if (state.timer) clearTimer(state.timer);
    state.timer = null;
    try {
      state.store?.close();
    } catch {}
    state.store = null;
  };
  const settleStop = () => {
    if (!state.stopLater) return;
    const { resolve } = state.stopLater;
    state.stopLater = null;
    closeNow();
    resolve();
  };
  // Everything a pass waits for goes through here, already started.
  const waitOn = (started) => {
    settleStop();
    return started;
  };
  const noteError = (code) => {
    state.lastError = { code, at: new Date(now()).toISOString() };
  };

  const checkAvailability = async () => {
    state.checkedAt = now();
    if (!resolveRunner()) {
      state.phase = "unavailable";
      state.code = "gbrain_missing";
      return;
    }
    const result = await gbrain.listSources();
    if (result.spawnError === "ENOENT" || result.spawnError === "EACCES") {
      state.phase = "unavailable";
      state.code = "gbrain_missing";
      return;
    }
    const sources = Array.isArray(result.json?.sources) ? result.json.sources : null;
    if (result.exitCode !== 0 || !sources) {
      state.phase = "unavailable";
      state.code = "gbrain_failed";
      warn("gbrain sources list failed (" + describeRun(result) + "): " + tail(result.stderr));
      return;
    }
    const relay = sources.find((source) => source?.id === "relay");
    if (!relay || !relay.local_path || relay.archived) {
      state.phase = "unavailable";
      state.code = "source_missing";
      return;
    }
    if (relay.federated !== false) {
      state.phase = "unavailable";
      state.code = "source_federated";
      return;
    }
    if (state.phase !== "ready") log("ready: gbrain source relay (not federated)");
    state.phase = "ready";
    state.code = null;
    state.checkout = String(relay.local_path);
  };

  // The conversations the engine has messages of, as of the last scan.
  const listed = new Set();

  // A conversation is due when its engine mark (message count, last
  // message) or its newest bridge row moved. Thread replies do not always
  // move the engine mark, so a conversation active in the last day is also
  // looked at again once an hour; an unchanged page is never rewritten.
  const scan = async () => {
    const { workspaceKey, agentName } = getAuth();
    const list = await engine.conversations(workspaceKey);
    const bridgeLatest = new Map();
    for (const row of getBridgeStore()?.latestPerConversation?.() || []) bridgeLatest.set(String(row.conversationId), row);
    const archive = store();
    listed.clear();
    const slice = createSlicer(giveTurn);
    const unchecked = [];
    const parkedCut = [];
    for (const conversation of Array.isArray(list) ? list : []) {
      await slice();
      if (Number(conversation?.message_count) > 0) listed.add(String(conversation.id));
      const participants = Array.isArray(conversation?.participants) ? conversation.participants.map(String) : [];
      if (!conversation?.id || participants.length !== 2) continue;
      const boxAgent = participants.includes(agentName);
      const [first, second] = [...participants].sort();
      const relayAgent = boxAgent ? agentName : first;
      const relayPeer = boxAgent ? participants.find((name) => name !== agentName) : second;
      const bridge = bridgeLatest.get(String(conversation.id));
      const sourceMark = [
        Number(conversation.message_count) || 0,
        conversation.last_message?.id || "",
        conversation.last_message?.created_at || "",
        bridge ? bridge.messageId + ":" + bridge.state + ":" + bridge.updatedAt : "",
      ].join("|");
      archive.noteActivity({ conversationId: String(conversation.id), relayAgent, relayPeer, boxAgent, sourceMark });
      const stored = archive.getConversation(conversation.id);
      if (
        stored.state === "idle" &&
        now() - stored.lastActivityAt < kRevisitWindowMs &&
        now() - (stored.lastSavedAt || 0) >= kRevisitEveryMs &&
        now() - (stored.nextAttemptAt || 0) >= kRevisitEveryMs
      ) {
        archive.updateConversation(stored.conversationId, { state: "due", nextAttemptAt: now() });
      } else if (!state.unchecked) {
        if (stored.state === "idle" && archive.listParts(stored.conversationId).some((row) => !row.frozen && !isProven(row))) unchecked.push(stored.conversationId);
        if (stored.state === "parked" && stored.code === "revision_conflict") parkedCut.push(stored.conversationId);
      }
    }
    if (!state.unchecked) {
      state.unchecked = new Set(unchecked);
      state.parkedCut = new Set(parkedCut);
    }
  };

  const readEngineMessages = async (conversationId, slice) => {
    const messages = [];
    let before = null;
    for (let page = 0; page < kTranscriptPagesMax; page += 1) {
      const result = await waitOn(conversations.transcript(conversationId, { before, limit: kTranscriptPageSize, strict: true }));
      messages.push(...result.messages);
      await slice();
      if (!result.nextBefore) break;
      before = result.nextBefore;
    }
    return messages;
  };

  const readSession = async (sessionKey, slice) => {
    if (typeof requestGateway !== "function") return [];
    const rows = [];
    let cursor = null;
    for (let page = 0; page < kHistoryPagesMax; page += 1) {
      const history = await waitOn(requestGateway("chat.history", { sessionKey, limit: kHistoryPageSize, ...(cursor ? { cursor } : {}) }, kHistoryTimeoutMs));
      rows.unshift(...buildHistoryMessages({ history, sessionKey }).messages);
      await slice();
      cursor = String(history?.olderCursor || "");
      if (!cursor) break;
    }
    // chat.history cuts long messages for display; an answer it cut is read
    // again whole (up to the relay's 64,000-character ceiling) before it is
    // saved. A failed read throws, so the conversation backs off and retries.
    for (const [index, row] of rows.entries()) {
      const messageId = row.role === "assistant" ? cutHistoryMessageId(row) : null;
      if (!messageId) continue;
      const whole = await waitOn(readWholeHistoryText({ requestGateway, sessionKey, row, maxChars: kMaxLongTextChars, timeoutMs: kHistoryTimeoutMs }));
      if (whole.text) rows[index] = { ...row, content: whole.text };
      else if (!cutAnswersWarned.has(messageId)) {
        cutAnswersWarned.add(messageId);
        warn("box answer " + messageId + " is saved as chat.history cut it: OpenClaw did not return it whole (" + whole.reason + ")");
      }
    }
    return rows;
  };

  const backoff = (conversation, code, { attempts = conversation.attempts + 1, delayMs = null } = {}) => {
    const delay = delayMs ?? Math.min(kBackoffMaxMs, kBackoffMinMs * 2 ** Math.min(attempts - 1, 16));
    store().updateConversation(conversation.conversationId, { state: "backoff", code, attempts, nextAttemptAt: now() + delay });
  };
  const park = (conversation, code) => {
    store().updateConversation(conversation.conversationId, { state: "parked", code, nextAttemptAt: 0 });
    noteError(code);
    warn("conversation " + conversation.conversationId + " parked: " + code + " (waits for Retry on the Relay page)");
  };

  const utcDay = () => new Date(now()).toISOString().slice(0, 10);

  const markCommitted = (conversation, part, slug, hash, revision) => {
    const row = currentPart(conversation, part);
    const bytes = row?.pendingMarkdown ? Buffer.byteLength(row.pendingMarkdown) : row?.savedBytes || 0;
    store().addPeerBytes(conversation.relayPeer, utcDay(), bytes - (row?.savedBytes || 0));
    store().updatePart(conversation.conversationId, part.part, {
      savedBytes: bytes,
      savedHash: hash,
      revision,
      pendingMarkdown: null,
      pendingHash: null,
      requestId: null,
      requestPending: false,
      earlierRequests: null,
      savedAt: now(),
      ...(row && isProven(row) ? { pageProof: proofOf(row.entryIds, hash) } : {}),
    });
    store().queueCommit(slug + ".md");
    state.lastSavedAt = new Date(now()).toISOString();
  };

  // A queued write commits when gbrain's writer gets to it; the receipt is
  // read again after gbrain's retry_after_ms, then less often (30 s doubling
  // to 5 min) while it stays queued.
  const pendingDelay = (retryAfterMs, polls) =>
    Math.min(kPendingPollMaxMs, Math.max(kPendingPollMinMs, Number(retryAfterMs) || 0, polls ? kTickMs * 2 ** Math.min(polls - 1, 8) : 0));

  const noteMissing = () => {
    state.phase = "unavailable";
    state.code = "gbrain_missing";
    state.checkedAt = now();
  };

  // A write that a newer one replaces before gbrain answered it for good.
  const withEarlier = (row) => [...row.earlierRequests, row.requestId].filter(Boolean).slice(-kMaxEarlierRequests);

  // Returns "done" when this part needs nothing more now, else the
  // conversation's state was set and processing stops.
  const settleOutcome = (conversation, part, slug, outcome, hash) => {
    if (outcome.kind === "committed") {
      markCommitted(conversation, part, slug, hash, outcome.revision);
      return "done";
    }
    if (outcome.kind === "pending") {
      store().updatePart(conversation.conversationId, part.part, { requestPending: true });
      backoff(conversation, "write_pending", { attempts: conversation.attempts + 1, delayMs: pendingDelay(outcome.retryAfterMs, conversation.attempts) });
      return "stop";
    }
    if (outcome.kind === "missing") {
      store().updatePart(conversation.conversationId, part.part, { requestPending: false });
      noteMissing();
      return "stop";
    }
    if (outcome.kind === "stop") {
      store().updatePart(conversation.conversationId, part.part, { requestPending: false, requestId: null });
      park(conversation, "gbrain_stopped");
      return "stop";
    }
    if (outcome.kind === "revision_conflict") {
      store().updatePart(conversation.conversationId, part.part, { requestPending: false, requestId: null });
      park(conversation, "revision_conflict");
      return "stop";
    }
    if (outcome.kind === "busy") {
      // A put that timed out or was killed may still have been accepted, so
      // its request is read back before any other write to this page.
      store().updatePart(conversation.conversationId, part.part, { requestPending: Boolean(outcome.ambiguous), ...(outcome.sameRequest ? {} : { requestId: null }) });
      backoff(conversation, outcome.code);
      if (outcome.code !== "gbrain_busy") noteError(outcome.code);
      return "stop";
    }
    // A run that failed without a word can have left a write behind.
    store().updatePart(conversation.conversationId, part.part, { requestPending: false, requestId: null, earlierRequests: withEarlier(currentPart(conversation, part)) });
    backoff(conversation, outcome.code || "gbrain_failed");
    noteError(outcome.code || "gbrain_failed");
    return "stop";
  };

  // A part's page as the brain holds it. It is this conversation's only when
  // its frontmatter says so, or when it is the start of that frontmatter (an
  // exit cut the write short). problem: gbrain did not say what the page holds.
  const readPage = async (conversation, slug, part) => {
    const result = await waitOn(gbrain.getPage(slug));
    const outcome = classifyWrite(result);
    if (outcome.gbrainCode === "page_not_found") return { ours: false };
    if (outcome.kind !== "committed" || !result.json?.revision) return { ours: false, problem: outcome };
    const frontmatter = result.json.frontmatter || {};
    const text = String(result.json.compiled_truth || "");
    const timeline = String(result.json.timeline || "");
    const page = { revision: String(result.json.revision), type: result.json.type, title: result.json.title, tags: result.json.tags, frontmatter, text, timeline, body: text + "\n" + timeline };
    const isOurHead = () => {
      const head = renderPage({ conversation, part, entries: [] });
      const known = head.slice(0, head.indexOf("\nstarted_at: ") + 1);
      return isCutInHead({ frontmatter, body: page.body.slice(0, known.length) }, head);
    };
    page.ours = frontmatter.conversation_id === undefined ? isOurHead() : String(frontmatter.conversation_id) === String(conversation.conversationId);
    return page;
  };

  const waitForPage = (conversation, slug, outcome) => {
    if (outcome.kind === "missing") return noteMissing();
    if (outcome.kind === "stop") return park(conversation, outcome.code);
    const code = outcome.kind === "busy" ? outcome.code : "gbrain_failed";
    backoff(conversation, code);
    if (code !== "gbrain_busy") noteError(code);
    log("could not read " + slug + "; its conversation waits");
  };

  // An entry is on a found page when the page holds its heading up to the
  // author (a status label may have changed since) followed by its body,
  // each place on the page counted for one entry only. Only a heading at
  // the start of a line outside every fence counts: a message that quotes
  // another entry carries that copy inside its own fence.
  const entriesOnPage = (entries, body) => {
    const topLevel = new Set();
    let fenceMarks = "";
    for (let at = 0; at <= body.length; ) {
      const lineEnd = body.indexOf("\n", at);
      const line = body.slice(at, lineEnd === -1 ? body.length : lineEnd);
      if (fenceMarks) {
        if (line === fenceMarks) fenceMarks = "";
      } else {
        const open = /^(\x60{3,})text$/.exec(line);
        if (open) fenceMarks = open[1];
        else topLevel.add(at);
      }
      if (lineEnd === -1) break;
      at = lineEnd + 1;
    }
    const used = new Set();
    const found = [];
    for (const entry of entries) {
      if (!entry.block) {
        found.push(entry.id);
        continue;
      }
      const [heading, ...rest] = entry.block.split("\n");
      const key = heading.split(" · ").slice(0, 2).join(" · ");
      const tail = rest.join("\n");
      for (let at = body.indexOf(key); at !== -1; at = body.indexOf(key, at + 1)) {
        const lineEnd = body.indexOf("\n", at);
        if (used.has(at) || !topLevel.has(at) || lineEnd === -1 || !body.startsWith(tail, lineEnd + 1)) continue;
        used.add(at);
        found.push(entry.id);
        break;
      }
    }
    return found;
  };

  const currentPart = (conversation, part) => store().getPart(conversation.conversationId, part.part);

  // Checked right before a put, after any pending write of the part is
  // resolved, so the growth is measured against what the brain holds.
  const overBudget = (conversation, markdown, savedBytes) => {
    const growth = Buffer.byteLength(markdown) - (savedBytes || 0);
    if (growth <= 0) return false;
    const usage = store().peerUsage(conversation.relayPeer, utcDay());
    if (usage.totalBytes + growth > peerTotalBytes) {
      park(conversation, "peer_budget_total");
      warn("@" + conversation.relayPeer + " is past its brain archive budget (" + usage.totalBytes + " of " + peerTotalBytes + " bytes); its conversations wait until the budget is raised and Retry is pressed");
      return true;
    }
    if (usage.dayBytes > 0 && usage.dayBytes + growth > peerDailyBytes) {
      backoff(conversation, "peer_budget_daily", { delayMs: Math.ceil((now() + 1) / kDayMs) * kDayMs - now() });
      log("@" + conversation.relayPeer + " reached today's brain archive budget (" + usage.dayBytes + " of " + peerDailyBytes + " bytes); saving resumes after 00:00 UTC");
      return true;
    }
    return false;
  };

  // The writes this process sent. Any other one was sent by a process that is
  // gone. Before 0.10.426 gbrain could get only the start of such a page.
  const sentHere = new Set();

  // gbrain refused a page because it holds another one. When that is an earlier
  // write of this row, and nobody changed it since, the page can go out again
  // on its revision. Returns "taken", "stop" when gbrain could not tell, or null.
  const takeEarlier = async (conversation, part, slug) => {
    const { earlierRequests } = currentPart(conversation, part);
    if (!earlierRequests.length) return null;
    const page = await readPage(conversation, slug, part.part);
    if (page.problem) {
      waitForPage(conversation, slug, page.problem);
      return "stop";
    }
    if (!page.ours) return null;
    for (const requestId of earlierRequests.reverse()) {
      const outcome = classifyWrite(await waitOn(gbrain.readWriteRequest(requestId)));
      if (outcome.kind === "missing" || outcome.kind === "busy") {
        waitForPage(conversation, slug, outcome);
        return "stop";
      }
      if (outcome.kind !== "committed" || String(outcome.revision) !== page.revision) continue;
      store().updatePart(conversation.conversationId, part.part, { revision: page.revision, savedHash: kUnknownPage });
      return "taken";
    }
    return null;
  };

  // Reads back a write whose answer this box does not have. Returns "saved",
  // "open" when the part's page still has to be sent, or "stop" when the
  // conversation waits. The stored page is let go only when gbrain's page was
  // read and holds it.
  const settleRequest = async (conversation, row) => {
    const update = (fields) => store().updatePart(conversation.conversationId, row.part, fields);
    const unsure = row.savedHash ? { savedHash: kUnknownPage } : {};
    const result = await waitOn(gbrain.readWriteRequest(row.requestId));
    const outcome = classifyWrite(result);
    if (outcome.gbrainCode === "not_found") {
      // It can still be on its way; gbrain refuses it once the page is sent again.
      update({ requestPending: false, ...unsure });
      return "open";
    }
    if (outcome.kind === "missing") {
      noteMissing();
      return "stop";
    }
    if (outcome.kind === "busy") {
      backoff(conversation, outcome.code);
      return "stop";
    }
    const isKnown = Boolean(result.json?.state || result.json?.write_request?.state);
    if (outcome.kind === "pending" ? !sentHere.has(row.requestId) : outcome.kind === "failed" && !isKnown) {
      // It can wait in gbrain's queue until another write comes, or gbrain did
      // not say what became of it: the page is sent as a new write.
      update({ requestId: null, requestPending: false, earlierRequests: withEarlier(row), ...unsure });
      return "open";
    }
    if (outcome.kind !== "pending" && outcome.kind !== "committed") warn("write request for " + row.slug + " ended " + describeRun(result));
    if (outcome.kind === "committed" && row.pendingMarkdown) {
      const page = await readPage(conversation, row.slug, row.part);
      if (page.problem) {
        waitForPage(conversation, row.slug, page.problem);
        return "stop";
      }
      const isThatWrite = page.revision === String(outcome.revision);
      if (isThatWrite && comparePage(page, row.pendingMarkdown) !== "whole") {
        update({ requestId: null, requestPending: false, revision: page.revision, savedHash: kUnknownPage });
        log("gbrain does not have the whole of " + row.slug + " (AlphaClaw exited while sending it); sending it again");
        return "open";
      }
      if (page.revision && !isThatWrite && !(page.ours && hadEveryBlock(page, row.pendingMarkdown))) {
        // Someone changed a page that was cut. The row keeps its revision, so gbrain
        // refuses the next write, and the stored page is kept.
        update({ requestId: null, requestPending: false, ...unsure });
        return "open";
      }
    }
    if (outcome.kind === "revision_required" || outcome.kind === "revision_conflict") {
      update({ requestId: null, requestPending: false });
      const taken = await takeEarlier(conversation, row, row.slug);
      if (taken) return taken === "taken" ? "open" : "stop";
      if (outcome.kind === "revision_required") return "open";
    }
    return settleOutcome(conversation, row, row.slug, outcome, row.pendingHash) === "done" ? "saved" : "stop";
  };

  // Settles every write of the conversation that is still open, before anything
  // is planned from its rows. A version before 0.10.450 did not mark a write
  // it was cut off from.
  const settleRequests = async (conversation) => {
    let saved = false;
    for (const row of store().listParts(conversation.conversationId)) {
      if (row.frozen || !row.requestId || (!row.requestPending && isProven(row))) continue;
      const outcome = await settleRequest(conversation, row);
      if (outcome === "stop") return "stop";
      if (outcome === "saved") saved = true;
    }
    return saved ? "saved" : "open";
  };

  // Stores a part's entries together with the page that holds them: the page
  // to send, or null when that is the one already saved.
  const bookPart = (conversation, part, slug, markdown, hash) => {
    const row = currentPart(conversation, part);
    const isSame = Boolean(markdown) && row?.pendingHash === hash;
    store().bookPart({
      conversationId: conversation.conversationId,
      part: part.part,
      slug,
      entryIds: part.entryIds,
      closed: part.closed,
      pendingMarkdown: markdown,
      pendingHash: markdown && hash,
      pageProof: proofOf(part.entryIds, hash, Boolean(markdown)),
      requestId: isSame ? row.requestId : null,
      earlierRequests: !row ? [] : isSame ? row.earlierRequests : withEarlier(row),
    });
  };

  // Books a page that was made with the secrets as they are, or returns why it
  // was not.
  const bookReady = (conversation, part, slug, markdown, notReady) => {
    let reason = null;
    store().transaction(() => {
      bookPart(conversation, part, slug, markdown, hashPage(markdown));
      reason = notReady();
      return !reason;
    });
    return reason;
  };

  // A refused page is kept: it can hold the only copy left of a message.
  const refuse = (conversation, part, slug, markdown, residue, notReady) => {
    const reason = bookReady(conversation, part, slug, markdown, notReady);
    if (reason) return reason;
    park(conversation, "masked_refused");
    warn("page " + slug + " refused: it still matched the secret scanner (" + residue + ") after masking; nothing was written");
    return "stop";
  };

  // notReady() reads the secrets. It answers "behind" when there are any the
  // page was not cleaned with, and "unreadable" when a store of them could not
  // be read. It is asked right before every put, with nothing awaited in
  // between; such a page is not sent, and that answer is returned. Which
  // messages a page holds is stored only together with the page itself, right
  // before its put, so a page that could not be cleaned leaves its messages
  // unassigned and the next pass plans them again. The write is marked open
  // before the put, so a restart meanwhile reads it back. "again": the page
  // can go out on another revision, after it was cleaned and scanned again.
  const writePart = async (conversation, part, slug, markdown, partEntries, notReady) => {
    const update = (fields) => store().updatePart(conversation.conversationId, part.part, fields);
    const hash = hashPage(markdown);
    const reason = bookReady(conversation, part, slug, markdown, notReady);
    if (reason) return reason;
    const current = currentPart(conversation, part);
    if (overBudget(conversation, markdown, current.savedBytes)) return "stop";
    const requestId = current.requestId || crypto.randomUUID();
    sentHere.add(requestId);
    update({ requestId, requestPending: true });
    const result = await waitOn(gbrain.putPage({ slug, markdown, requestId, expectedRevision: current.revision }));
    const outcome = classifyWrite(result);
    if (outcome.kind !== "committed") log("put " + slug + ": " + describeRun(result) + (result.stderr && outcome.kind !== "pending" ? " " + tail(result.stderr) : ""));
    if (outcome.gbrainCode === "idempotency_conflict") {
      // gbrain got other bytes under this id from a process that is gone. The
      // write stays open, and the next pass reads it back.
      sentHere.delete(requestId);
      backoff(conversation, "write_pending");
      return "stop";
    }
    if (outcome.kind !== "revision_required" && outcome.kind !== "revision_conflict") return settleOutcome(conversation, part, slug, outcome, hash);
    update({ requestId: null, requestPending: false });
    const taken = await takeEarlier(conversation, part, slug);
    if (taken) return taken === "taken" ? "again" : "stop";
    if (outcome.kind === "revision_conflict") return settleOutcome(conversation, part, slug, outcome, hash);
    const page = await readPage(conversation, slug, part.part);
    if (page.problem) {
      waitForPage(conversation, slug, page.problem);
      return "stop";
    }
    if (!page.ours) return settleOutcome(conversation, part, slug, { kind: "revision_conflict" }, hash);
    if (!current.savedHash && !isCutCopy(page, current.pendingMarkdown)) {
      // This box never wrote this part (archive.db lost or replaced), so the
      // page may hold messages the engine no longer has: it is kept as it
      // is, and entries it does not hold continue on the next part. A copy
      // with messages that are gone from their source is kept too.
      update({
        entryIds: entriesOnPage(partEntries, page.body),
        closed: true,
        frozen: true,
        revision: page.revision,
        ...(part.complete ? { pendingMarkdown: null, pendingHash: null } : {}),
      });
      if (!part.complete) warn(slug + " is not the page this box sent; messages gone from their source stay in archive.db only");
      log("kept " + slug + " as found (written before this archive.db); new messages continue on the next part");
      return "replan";
    }
    update({ revision: page.revision });
    return "again";
  };

  // The conversation's parts, each listing only entries its page holds
  // (held.js), so every other entry is planned again. Rows without a proof are
  // from an older version, which stored a plan before its pages, and could
  // count a page as saved that gbrain got cut short. What was not sent yet is
  // rendered whole anyway when its sources are all there; any other row is
  // checked against its page once, and dropped when there is none. Null when
  // the pass ends here.
  const provenParts = async ({ conversation, sourcesById, secrets, quiet, slice }) => {
    const rows = [];
    let pass = null;
    const entryOf = (id) => {
      if (!pass) secrets.read();
      pass ||= { maskText: secrets.masker() };
      return toEntry(sourcesById.get(id)[0], pass).entry;
    };
    for (const row of store().listParts(conversation.conversationId)) {
      await slice();
      // An older version that refused a page forgot its open write too, so a
      // page this row knows nothing of can be in the brain.
      const forgotten = row.requestPending ? !row.requestId : !row.savedHash && !row.pendingMarkdown;
      const hasSources = row.entryIds.every((id) => sourcesById.has(id));
      const allThere = !forgotten && hasSources;
      if (row.frozen || isProven(row) || (allThere && (row.pendingMarkdown || !row.savedHash))) {
        // The page saved before the one to send was never checked, so that one
        // is sent also when it reads the same.
        const fields = !row.frozen && !isProven(row) && row.savedHash ? { savedHash: kUnknownPage } : {};
        if (fields.savedHash) store().updatePart(conversation.conversationId, row.part, fields);
        rows.push({ ...row, ...fields });
        continue;
      }
      const page = row.pendingMarkdown ? { ours: true, revision: row.revision, body: row.pendingMarkdown } : await readPage(conversation, row.slug, row.part);
      if (page.problem) {
        waitForPage(conversation, row.slug, page.problem);
        return null;
      }
      const render = (ids) => renderPage({ conversation, part: row.part, entries: ids.map(entryOf).filter(Boolean) });
      const isCut = () => hasSources && isCutCopy(page, render(row.entryIds));
      // A Retry drops the revision of every page of a conversation, so that one
      // was not changed when it still is a cut copy.
      const isMoved = page.revision !== row.revision && !(page.ours && !row.revision && isCut());
      // What this box wrote is its own, also cut before its conversation_id.
      if (!isMoved) page.ours = true;
      // A page removed from the brain is not brought back.
      if (!page.ours && allThere) {
        rows.push(row);
        continue;
      }
      if (!page.ours && !row.savedHash) {
        store().deletePart(conversation.conversationId, row.part);
        continue;
      }
      const sources = new Map();
      for (const id of row.entryIds) {
        const [source] = sourcesById.get(id) || [];
        if (source) sources.set(id, { at: source.at, key: source.block ?? keyOf(source.heading), block: source.block });
      }
      const held = new Set(page.ours ? heldEntries({ entryIds: row.entryIds, sources, blockOf: (id) => entryOf(id)?.block, page: page.body }) : []);
      // What a person removed is not brought back either: from a changed page,
      // or with the page, unless that one is another conversation's now. What is
      // gone from its source stays listed on a changed page, which can hold it
      // in other words, so that page is never written again.
      const isTaken = !page.ours && page.frontmatter?.conversation_id !== undefined;
      const hadIt = !isMoved || isTaken ? () => false : page.ours ? hadUpTo(page) : (at) => Date.parse(at) <= row.savedAt;
      const removed = new Set(row.entryIds.filter((id) => !held.has(id) && sources.has(id) && hadIt(sources.get(id).at)));
      const entryIds = row.entryIds.filter((id) => held.has(id) || removed.has(id) || (isMoved && page.ours && !sources.has(id)));
      const isShort = entryIds.length < row.entryIds.length;
      if (isShort) log(row.slug + " holds " + held.size + " of " + row.entryIds.length + " planned entries");
      if (removed.size) log(row.slug + " was changed by someone; " + removed.size + " entries that are not on it any more are not written again unless Retry is pressed for that page");
      // A page nobody changed since can be sent again whole.
      if (allThere && (isShort ? !isMoved && !(quiet && row.closed) : !quiet)) {
        const fields = isShort ? { savedHash: kUnknownPage } : {};
        store().updatePart(conversation.conversationId, row.part, fields);
        rows.push({ ...row, ...fields });
        continue;
      }
      // A page that moved past the revision this box last wrote was changed by
      // someone else (its next write then waits for Retry), unless it is the
      // page a forgotten write of this box made.
      const isForgottenWrite = () => hasSources && ((comparePage(page, render(entryIds)) === "whole" && hasHeadOf(page, render(entryIds))) || isCut());
      const isOurs = !isMoved || (forgotten && isForgottenWrite());
      // Kept as found: a page that is not ours any more, or that this box has no
      // hash for, and a changed page that lacks a message still in its source.
      // That one goes to the next page, unless a person removed it. When only
      // the last messages of the page or of its plan are gone, it can also be
      // one that was cut outside a message or never got them: the next write
      // waits for Retry, which sends them all.
      const lastAt = [...held].map((id) => sources.get(id)?.at || "").sort().at(-1);
      const lastHeld = row.entryIds.findLastIndex((id) => held.has(id));
      const isLacking = !isOurs && row.entryIds.some((id, index) => sources.has(id) && !held.has(id) && (!removed.has(id) || (sources.get(id).at < lastAt && index < lastHeld)));
      const fields = {
        entryIds,
        pageProof: proofOfRow({ ...row, entryIds }),
        requestPending: false,
        ...(isLacking || !page.ours || !(row.savedHash || row.pendingMarkdown) ? { frozen: true, closed: true } : {}),
        ...(isOurs ? { revision: page.revision } : {}),
      };
      store().updatePart(conversation.conversationId, row.part, fields);
      rows.push({ ...row, ...fields });
    }
    return rows;
  };

  // A version before 0.10.426 parked a conversation when gbrain had got only
  // the start of a page. When the page in the brain is still that start of the
  // stored copy, it can be sent again without a Retry.
  const releaseCutPages = async () => {
    for (const conversationId of state.parkedCut) {
      settleStop();
      if (state.stopped) return;
      const conversation = store().getConversation(conversationId);
      if (conversation?.state === "parked" && conversation.code === "revision_conflict") {
        for (const row of store().listParts(conversationId)) {
          if (row.frozen || !row.savedHash || !row.pendingMarkdown || row.requestId || isProven(row)) continue;
          const page = await readPage(conversation, row.slug, row.part);
          if (page.problem?.kind === "missing") return noteMissing();
          if (page.problem) {
            state.parkedCut.delete(conversationId);
            state.parkedCut.add(conversationId);
            return;
          }
          if (!page.ours || !isCutCopy(page, row.pendingMarkdown)) continue;
          store().updatePart(conversationId, row.part, { revision: page.revision, savedHash: kUnknownPage });
          store().updateConversation(conversationId, { state: "due", code: null, attempts: 0, nextAttemptAt: now() });
          log("gbrain has only the start of " + row.slug + " (AlphaClaw exited while sending it); sending it again");
        }
      }
      state.parkedCut.delete(conversationId);
    }
  };

  // Every secret read since the tick started. A masker without forPass reads
  // them for every text, so its pages are never behind.
  const startSecrets = () =>
    typeof maskText.forPass === "function"
      ? maskText.forPass()
      : {
          read: () => 0,
          unreadable: () => false,
          masker: () => maskText,
          digest: () => null,
          get secrets() {
            return collectSecrets();
          },
        };

  // What each closed part's saved page was made from (digestPart), by
  // conversation, so a pass leaves the part alone while that is the same. It
  // is kept in memory only: the first pass after a start renders every part.
  const savedFrom = new Map();

  const readSources = async (rows, slice) => {
    const sources = [];
    const sourcesById = new Map();
    for (const source of listSources(rows)) {
      source.digest = digestSource(source);
      sources.push(source);
      if (sourcesById.has(source.id)) sourcesById.get(source.id).push(source);
      else sourcesById.set(source.id, [source]);
      await slice();
    }
    return { sources, sourcesById };
  };

  // The conversation's entries, cleaned with the secrets as they are at the
  // start of the pass, except those no page needs: a closed part made from
  // the same as its saved page (unchanged), and a closed part that has lost
  // sources or was kept as found, which stays as last written.
  const readEntries = async ({ conversation, stored, sources, sourcesById, secrets, slice }) => {
    const secretsRead = secrets.read();
    const secretsDigest = secrets.digest();
    const archive = store();
    let copies = archive.hasCopies(conversation.conversationId) ? copiesOf(conversation, (id) => sourcesById.get(id).length) : null;
    let startsCopies = false;
    const makeMasker = () => secrets.masker(() => {
      startsCopies = true;
    });
    const pass = { maskText: makeMasker(), copies };
    const known = savedFrom.get(conversation.conversationId) || new Map();
    savedFrom.set(conversation.conversationId, known);
    const digestOf = (part, entryIds, savedHash) =>
      digestPart({
        conversation,
        part,
        sourceDigests: entryIds.map((id) => sourcesById.get(id).map((source) => source.digest)),
        secretsDigest,
        savedHash,
      });
    const unchanged = new Set();
    const skipped = new Set();
    for (const row of stored) {
      await slice();
      if (!row.closed) continue;
      if (!row.frozen) {
        if (!row.savedHash || row.pendingMarkdown || row.requestPending) continue;
        if (row.entryIds.every((id) => sourcesById.has(id))) {
          if (!known.has(row.part) || known.get(row.part) !== digestOf(row.part, row.entryIds, row.savedHash)) continue;
          unchanged.add(row.part);
        }
      }
      for (const id of row.entryIds) skipped.add(id);
    }
    const entries = [];
    const sourceOf = new Map();
    const onParts = new Set(stored.flatMap((row) => row.entryIds).filter((id) => sourcesById.has(id) && !skipped.has(id)));
    let newBytes = 0;
    for (const source of sources.sort(byTime)) {
      if (skipped.has(source.id)) continue;
      const { entry } = toEntry(source, pass);
      if (entry) {
        entries.push(entry);
        sourceOf.set(entry.id, source);
        if (!onParts.delete(entry.id)) newBytes += entry.bytes;
      }
      // Once stopped, the pass sends one page: messages that are new and past
      // that page are left to the next start.
      if (state.stopLater && !onParts.size && newBytes > kPartMaxBytes) break;
      if (copies?.pending() >= kCopyBatch) copies.flush();
      await slice();
    }
    copies?.flush();
    // Every text of the conversation gets a copy before a page of it is sent.
    const startCopies = async (maskText) => {
      if (copies || !startsCopies) return;
      copies = copiesOf(conversation, (id) => sourcesById.get(id).length);
      for (const source of sources) {
        if (source.text !== undefined) copies.clean(source, { maskText });
        if (copies.pending() >= kCopyBatch) copies.flush();
        await slice();
      }
      copies.flush();
    };
    await startCopies(pass.maskText);
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    const cleanedWith = new Map();
    const isBehind = (part) => secrets.read() > (cleanedWith.get(part.part) ?? secretsRead);
    return {
      entries: () => entries.map((entry) => byId.get(entry.id)).filter(Boolean),
      unchanged,
      render: (part) => renderPage({ conversation, part: part.part, entries: part.entryIds.map((id) => byId.get(id)) }),
      partEntries: (part) => part.entryIds.map((id) => byId.get(id)).filter(Boolean),
      isBehind,
      // Cleans a part's messages again from their sources, with every secret
      // read so far.
      cleanAgain: async (part) => {
        const count = secrets.read();
        const every = { maskText: makeMasker(), copies };
        for (const id of part.entryIds) {
          byId.set(id, toEntry(sourceOf.get(id), every).entry);
          await slice();
        }
        copies?.flush();
        await startCopies(every.maskText);
        cleanedWith.set(part.part, count);
      },
      // A part cleaned again is rendered once more at the next pass, so it is
      // not noted.
      noteSaved: (part, hash) => {
        if (part.complete && part.closed && secretsDigest && !cleanedWith.has(part.part)) known.set(part.part, digestOf(part.part, part.entryIds, hash));
      },
      secretsAdded: () => secrets.read() > secretsRead,
    };
  };

  // What the conversation's pages are made from, or null when it could not be
  // read; it is tried again later then.
  const readConversation = async (conversation, slice) => {
    try {
      const { agentName } = getAuth();
      const messages = await readEngineMessages(conversation.conversationId, slice);
      // The default session plus one per lane the peer used (GST-2090);
      // lane rows get the lane in their id so two sessions never collide.
      const sessionRows = [];
      if (conversation.boxAgent) {
        const base = "agent:" + resolveAgentId() + ":" + kRelaySessionPrefix + conversation.relayPeer.toLowerCase();
        // Read first: a stop clears the bridge store before this pass notices it.
        const lanes = getBridgeStore()?.lanesForSender?.(conversation.relayPeer) || [];
        sessionRows.push(...(await readSession(base, slice)));
        for (const lane of lanes) {
          for (const row of await readSession(base + ":lane-" + lane, slice)) sessionRows.push({ ...row, id: row.id ? lane + ":" + row.id : row.id });
        }
      }
      return { boxAgent: conversation.boxAgent ? agentName : null, messages, sessionRows };
    } catch (error) {
      noteReadFailure(conversation, error);
      return null;
    }
  };
  const noteReadFailure = (conversation, error) => {
    backoff(conversation, "relay_read_failed");
    warn("could not read conversation " + conversation.conversationId + ": " + tail(error?.message || error));
  };

  // Returns "stopped" when the archive was stopped while it read or sent
  // something, "unreadable" when a page was not sent because a store of secrets
  // could not be read, and "again" when a secret appeared during the pass: it can be on
  // a page the pass had already gone by. quiet: nothing happened in the
  // conversation, so only what a page turns out not to hold is written, and a
  // saved page that would merely read differently now (a setting that is gone no
  // longer masks its value) is left alone.
  const processConversation = async (conversation, { secrets = startSecrets(), replans = 0, again = false, quiet = false } = {}) => {
    const archive = store();
    // stop() closes the store this pass opened.
    const stopped = () => state.store !== archive;
    // A secret that is only there for a few turns is noticed too.
    const slice = createSlicer(async () => {
      await giveTurn();
      secrets.read();
    });
    const rows = await readConversation(conversation, slice);
    if (!rows) return;
    if (stopped()) return "stopped";
    let read;
    let stored;
    let settled;
    // A stop that comes while a page or a write is looked up does not end the
    // pass before the page it makes is sent.
    try {
      const { sources, sourcesById } = await readSources(rows, slice);
      settled = await settleRequests(conversation);
      stored = settled === "stop" ? null : await provenParts({ conversation, sourcesById, secrets, quiet, slice });
      // Also when the pass ends here: this makes the copies its texts need.
      read = await readEntries({ conversation, stored: stored || store().listParts(conversation.conversationId), sources, sourcesById, secrets, slice });
    } catch (error) {
      noteReadFailure(conversation, error);
      return;
    }
    if (!stored) return;
    const baseSlug = conversationSlug(conversation);
    let plan = planParts({ storedParts: stored, entries: read.entries() });
    let wrote = again;
    for (let index = 0; index < plan.length; index += 1) {
      let part = plan[index];
      if (read.unchanged.has(part.part)) continue;
      await slice();
      const slug = partSlug(baseSlug, part.part);
      const row = currentPart(conversation, part);
      if (row?.frozen) continue;
      let markdown = part.complete ? read.render(part) : row.pendingMarkdown;
      if (!markdown) {
        if (part.changed) store().updatePart(conversation.conversationId, part.part, { closed: part.closed });
        continue;
      }
      const isSaved = (markdown) => hashPage(markdown) === currentPart(conversation, part)?.savedHash;
      if (quiet && row?.savedHash && row.savedHash !== kUnknownPage && !part.changed && !row.pendingMarkdown && !isSaved(markdown)) continue;
      if (!isSaved(markdown) && wrote) await waitOn(sleep(kWriteGapMs));
      let outcome = "behind";
      // A page whose messages are partly gone from the engine is masked again
      // as it was last made. Any page is cleaned again before it is sent again.
      let keptWith = -1;
      let isStale = false;
      let resends = 0;
      const isBehind = () => isStale || (part.complete ? read.isBehind(part) : secrets.read() > keptWith);
      const notReady = () => (isBehind() ? "behind" : secrets.unreadable() ? "unreadable" : null);
      for (let cleanings = 0; outcome === "behind" && !isSaved(markdown); ) {
        if (isBehind()) {
          // Secrets that keep changing leave the page to the next tick.
          if (cleanings === kMaxCleanings) {
            log("page " + slug + " waits for the next tick: the settings changed again each of the " + kMaxCleanings + " times it was cleaned");
            return;
          }
          cleanings += 1;
          isStale = false;
          if (!part.complete) {
            keptWith = secrets.read();
            markdown = maskMessages(row.pendingMarkdown, secrets.masker());
            continue;
          }
          await read.cleanAgain(part);
          // Its messages can be longer now. What does not fit any more goes to
          // the next page.
          if (part.changed && partBytes(read.partEntries(part)) > kPartMaxBytes) {
            plan = planParts({ storedParts: store().listParts(conversation.conversationId), entries: read.entries() });
            part = plan[index];
          }
          markdown = read.render(part);
          continue;
        }
        const around = maskMessages(markdown, ownWordsOn);
        const isOnMessages = (value) => markdown.includes(value) && markdown.split(value).length > around.split(value).length;
        const residue = findSecretResidue(markdown, { secrets: secrets.secrets.filter((value) => !secrets.isFromDatabases?.(value) || isOnMessages(value)) });
        outcome = residue
          ? refuse(conversation, part, slug, markdown, residue, notReady)
          : await writePart(conversation, part, slug, markdown, read.partEntries(part), notReady);
        if (outcome !== "again") continue;
        if (resends === kMaxResends) {
          settleOutcome(conversation, part, slug, { kind: "revision_conflict" });
          return;
        }
        resends += 1;
        isStale = true;
        outcome = "behind";
      }
      if (outcome === "unreadable") return outcome;
      if (outcome === "behind") {
        const saved = currentPart(conversation, part);
        if (part.changed || saved.pendingMarkdown || !isProven(saved)) bookPart(conversation, part, slug, null, saved.savedHash);
        read.noteSaved(part, saved.savedHash);
        continue;
      }
      wrote = true;
      if (outcome === "replan" && replans < kMaxReplans) return processConversation(conversation, { secrets, replans: replans + 1, again, quiet });
      if (outcome !== "done") return;
      if (stopped()) return "stopped";
      read.noteSaved(part, currentPart(conversation, part).savedHash);
    }
    if (!again && read.secretsAdded()) return "again";
    store().updateConversation(conversation.conversationId, {
      state: "idle",
      code: null,
      attempts: 0,
      nextAttemptAt: now(),
      dirtySince: null,
      ...(wrote || settled === "saved" ? { lastSavedAt: now() } : {}),
    });
    state.unchecked?.delete(conversation.conversationId);
  };

  const commitBatch = async () => {
    if (state.commitStopped || now() < state.commitRetryAt || !state.checkout) return;
    const archive = store();
    const pagePaths = archive.listCommits(kCommitBatchMax);
    if (!pagePaths.length) return;
    const result = await waitOn(gbrain.commitPush({
      checkout: state.checkout,
      message: "relay archive: " + pagePaths.length + " page" + (pagePaths.length === 1 ? "" : "s"),
      paths: pagePaths,
    }));
    if (result.exitCode === 0 || result.exitCode === 4) {
      archive.clearCommits(pagePaths);
      state.lastCommitAt = new Date(now()).toISOString();
      state.commitError = null;
      state.commitAttempts = 0;
      log("committed " + pagePaths.length + " page(s): " + (result.json?.outcome || "ok"));
      return;
    }
    if (result.spawnError === "ENOENT" || result.spawnError === "EACCES") {
      state.phase = "unavailable";
      state.code = "gbrain_missing";
      state.checkedAt = now();
      return;
    }
    const code = resultCode(result.json);
    if (result.exitCode === 3) {
      state.commitStopped = true;
      state.commitError = { code: "gbrain_stopped", at: new Date(now()).toISOString() };
      warn("gbrain git commit-push asked for a person (exit 3); commits wait for Retry");
      return;
    }
    const busy = result.exitCode === 75 || result.json?.retryable === true || kRetryableCodes.has(code);
    state.commitAttempts += 1;
    state.commitRetryAt = now() + Math.min(kBackoffMaxMs, kBackoffMinMs * 2 ** Math.min(state.commitAttempts - 1, 16));
    if (!busy) state.commitError = { code: "commit_failed", at: new Date(now()).toISOString() };
    log("gbrain git commit-push: " + describeRun(result) + (busy ? " (busy, retrying)" : " " + tail(result.stderr)));
  };

  // Before the first wait, the conversations that are due are copied: a key can
  // go, or AlphaClaw stop, during any of it.
  const waitForSecrets = async (secrets) => {
    if (typeof maskText.unreadableStores !== "function") return true;
    for (let attempt = 1; ; attempt += 1) {
      if (!maskText.unreadableStores().length) {
        if (state.lastError?.code === "secrets_unreadable") state.lastError = null;
        return true;
      }
      if (attempt === 1) {
        secrets.read();
        await copyWaiting(secrets);
        if (state.stopped) return false;
      }
      if (attempt === kSecretsReadTries) break;
      await waitOn(sleep(kSecretsRetryGapMs));
      if (state.stopped) return false;
    }
    noteError("secrets_unreadable");
    return false;
  };
  // A pass once every store can be read. A store that fails in the middle is
  // waited for once more before the tick gives up.
  const passWhenReadable = async (conversation, options) => {
    for (let attempt = 1; ; attempt += 1) {
      settleStop();
      // A stop in the gap before the conversation does not leave it out: its
      // messages can be gone at the next start.
      const isLate = attempt === 1 && state.stopped;
      const readable = await waitForSecrets(options.secrets);
      if (state.stopped && !(isLate && readable)) return "stopped";
      if (!readable) return "unreadable";
      const outcome = await processConversation(conversation, options);
      if (outcome !== "unreadable" || attempt === 2) return outcome;
    }
  };

  // Conversations that wait for a store of secrets are copied as often as they
  // would have been saved: when they move, and once an hour in their last day.
  const copied = new Map();
  const isSettled = (conversation) => now() - conversation.lastActivityAt >= kRevisitWindowMs;
  const needsCopy = (conversation) => {
    const last = copied.get(conversation.conversationId);
    return !last || last.sourceMark !== conversation.sourceMark || (!isSettled(conversation) && now() - last.at >= kRevisitEveryMs);
  };
  const copiesOf = (conversation, countOf) =>
    openCopies({ store: store(), conversationId: conversation.conversationId, isSettled: isSettled(conversation), isOnly: (source) => countOf(source.id) === 1 });
  const copyConversation = async (conversation, secrets) => {
    const archive = store();
    let count = -1;
    let maskText = null;
    const readSecrets = () => {
      const known = secrets.read();
      if (known === count) return;
      count = known;
      maskText = secrets.masker();
    };
    const slice = createSlicer(async () => {
      await giveTurn();
      readSecrets();
    });
    const at = now();
    const rows = await readConversation(conversation, slice);
    if (!rows || state.store !== archive) return;
    readSecrets();
    const counts = new Map();
    const sources = [];
    for (const source of listSources(rows)) {
      if (source.text !== undefined) sources.push(source);
      counts.set(source.id, (counts.get(source.id) || 0) + 1);
      await slice();
    }
    const copies = copiesOf(conversation, (id) => counts.get(id));
    for (const source of sources) {
      copies.clean(source, { maskText });
      if (copies.pending() >= kCopyBatch) copies.flush();
      await slice();
    }
    copies.flush();
    copied.set(conversation.conversationId, { sourceMark: conversation.sourceMark, at });
  };
  const copyWaiting = async (secrets) => {
    for (const conversation of store().listWorkable(now()).filter(isEligible).filter(needsCopy).slice(0, kBatchMax)) {
      settleStop();
      if (state.stopped) return;
      await copyConversation(conversation, secrets);
    }
  };

  // Drops the copies of relay messages past the engine's retention that a full
  // read no longer returns, one conversation an hour. Those of session rows
  // stay: a lane nobody used for that long is not read, and its rows are back
  // when it is used again.
  const sweep = { at: 0, after: "" };
  const sweepCopies = async () => {
    if (!(config.retentionDays > 0) || now() - sweep.at < kCopySweepEveryMs) return;
    sweep.at = now();
    const archive = store();
    const before = now() - (config.retentionDays + 1) * kDayMs;
    const conversationId = archive.nextWithOldCopies(before, sweep.after);
    sweep.after = conversationId || "";
    if (!conversationId) return;
    const slice = createSlicer(giveTurn);
    let messages;
    try {
      messages = await readEngineMessages(conversationId, slice);
    } catch {
      return;
    }
    if (state.store !== archive || (!messages.length && listed.has(conversationId))) return;
    const present = new Set(messages.map((message) => "m:" + message.id));
    const gone = archive.listOldCopies(conversationId, before).filter((copy) => !present.has(copy.id));
    for (let at = 0; at < gone.length; at += kCopyBatch) {
      archive.dropCopies(conversationId, gone.slice(at, at + kCopyBatch));
      await slice();
    }
  };

  const isEligible = (conversation) => {
    if (conversation.state !== "due") return true;
    const at = now();
    return at - conversation.lastActivityAt >= kDebounceMs || (conversation.dirtySince && at - conversation.dirtySince >= kBusyCapMs);
  };

  // Only the check of an older version's rows is due, nothing happened in the
  // conversation, and it is past the hourly second looks. Read from its row, so
  // a check that failed, waited for Retry or was cut off by a restart is still
  // quiet when it is tried again.
  const isQuiet = (conversation) => conversation.dirtySince === kOnlyChecked && isSettled(conversation);

  const tick = async () => {
    noteStep("relay brain archive");
    if (state.stopped || state.running || !enabled) return;
    state.running = true;
    try {
      const recheckAfter = state.phase === "ready" ? kReadyRecheckMs : kUnavailableRecheckMs;
      if (state.phase === "checking" || now() - state.checkedAt >= recheckAfter) await checkAvailability();
      if (state.phase !== "ready") return;
      try {
        await scan();
        state.lastScanError = null;
      } catch (error) {
        if (state.lastScanError !== String(error?.message || error)) warn("scan failed: " + tail(error?.message || error));
        state.lastScanError = String(error?.message || error);
        return;
      }
      settleStop();
      if (state.stopped) return;
      await releaseCutPages();
      if (state.stopped || state.phase !== "ready") return;
      const secrets = startSecrets();
      const work = store().listWorkable(now()).filter(isEligible).slice(0, kBatchMax).map((conversation) => ({ conversation, quiet: isQuiet(conversation) }));
      for (const id of state.unchecked) {
        if (work.length === kBatchMax) break;
        const conversation = store().getConversation(id);
        if (conversation.state === "idle") {
          const quiet = isSettled(conversation);
          if (quiet) store().updateConversation(id, { dirtySince: kOnlyChecked });
          work.push({ conversation, quiet });
        } else state.unchecked.delete(id);
      }
      const again = [];
      let isWaiting = false;
      for (const [index, { conversation, quiet }] of work.entries()) {
        if (state.stopped || state.phase !== "ready") break;
        if (index) await waitOn(sleep(kWriteGapMs));
        const outcome = await passWhenReadable(conversation, { secrets, quiet });
        if (outcome === "stopped") return;
        if (outcome === "unreadable") {
          noteError("secrets_unreadable");
          again.length = 0;
          isWaiting = true;
          break;
        }
        if (outcome === "again") again.push({ conversation, quiet });
      }
      // One more pass, after everything else, finds a secret that appeared
      // during the first. One that appears during that pass waits for the next
      // tick with something new, so the conversation always gets done.
      for (const { conversation, quiet } of again) {
        settleStop();
        if (state.stopped || state.phase !== "ready") break;
        const outcome = await passWhenReadable(conversation, { secrets, quiet, again: true });
        if (outcome === "stopped") return;
        if (outcome === "unreadable") {
          noteError("secrets_unreadable");
          isWaiting = true;
          break;
        }
      }
      if (isWaiting) {
        await copyWaiting(secrets);
        settleStop();
        if (state.stopped) return;
      }
      if (state.phase === "ready") await commitBatch();
      if (!state.stopped) await sweepCopies();
    } catch (error) {
      warn("tick failed: " + tail(error?.message || error));
    } finally {
      settleStop();
      // A page sent after a stop opened the store again.
      if (state.stopped) closeNow();
      state.running = false;
    }
  };

  const schedule = (delay) => {
    if (state.stopped) return;
    if (state.timer) clearTimer(state.timer);
    state.timer = setTimer(async () => {
      state.timer = null;
      await tick();
      schedule(kTickMs);
    }, delay);
    state.timer?.unref?.();
  };

  const start = () => {
    if (!enabled) {
      log("off (ALPHACLAW_RELAY_BRAIN=off)");
      return;
    }
    schedule(kFirstTickMs);
  };

  // Resolves once the archive is stopped: right away, or when the page a pass
  // is making is on its way.
  const stop = () => {
    if (!state.inTurn) {
      closeNow();
      return Promise.resolve();
    }
    if (!state.stopLater) {
      let resolve;
      const done = new Promise((settle) => (resolve = settle));
      state.stopLater = { done, resolve };
    }
    return state.stopLater.done;
  };

  const retry = () => {
    if (!enabled) return { retried: 0 };
    const retried = store().retryAll();
    state.commitStopped = false;
    state.commitRetryAt = 0;
    state.commitAttempts = 0;
    state.checkedAt = 0;
    state.lastError = null;
    schedule(0);
    return { retried };
  };

  const getStatus = () => {
    if (!enabled) return { enabled: false, phase: "off", code: null };
    let counts = null;
    let parked = [];
    let overBudget = [];
    try {
      counts = store().counts();
      parked = store().parkedCodes();
      overBudget = store().overBudget().map((row) => ({ ...row, resumesAt: row.resumesAt ? new Date(row.resumesAt).toISOString() : null }));
    } catch {}
    return {
      enabled: true,
      phase: state.phase,
      code: state.code,
      checkedAt: state.checkedAt ? new Date(state.checkedAt).toISOString() : null,
      lastSavedAt: state.lastSavedAt,
      lastError: state.lastError,
      lastCommitAt: state.lastCommitAt,
      commitError: state.commitError,
      commitsWaitForRetry: state.commitStopped,
      counts,
      parked,
      overBudget,
      budget: { peerDailyBytes, peerTotalBytes },
    };
  };

  return { start, stop, retry, getStatus, _internal: { tick, scan, checkAvailability, processConversation, commitBatch, state, store } };
};

module.exports = { createRelayBrainArchive, classifyWrite };
