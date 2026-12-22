const crypto = require("crypto");
const { buildHistoryMessages, cutHistoryMessageId, readWholeHistoryText } = require("../../chat/history");
const { kMaxLongTextChars } = require("../mcp-tools");
const { openArchiveStore } = require("./store");
const { createGbrainRunner, resolveGbrainBin } = require("./gbrain");
const { heldEntries, isProven, keyOf, proofOf } = require("./held");
const { byTime, digestPart, digestSource, listSources, toEntry, renderPage, planParts, partBytes, kPartMaxBytes, hashPage, remaskPage, conversationSlug, partSlug } = require("./render");
const { findSecretResidue } = require("./privacy");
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
//     -> one serial gbrain put per part page, 2 s apart
//          0 committed · 10 pending: poll write-request, never resubmit
//          3 stop: parked until a person presses Retry
//          75 / retryable 1 (queue_capacity, lock busy): backoff, same request
//          revision_required: re-read the page's revision, write once
//          revision_conflict: parked (the page changed in the brain)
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
      gbrain = bin ? createGbrainRunner({ bin, env }) : null;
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
    shuttingDown: false,
    store: null,
    lastScanError: null,
    // Quiet conversations with a part whose page was never checked (held.js),
    // listed by the first scan after a start. One leaves when a pass over it
    // ends, or when it is not idle any more, so nothing that interrupts its
    // check (gbrain gone, settings that keep changing) makes it forgotten.
    unchecked: null,
  };

  const log = (line) => logger.log("[relay-archive] " + line);
  const warn = (line) => logger.warn("[relay-archive] " + line);
  const cutAnswersWarned = new Set();
  const tail = (text) => String(maskText(String(text || "")) || "").trim().split("\n").slice(-3).join(" | ").slice(-300);
  const store = () => {
    if (!state.store) state.store = openArchiveStore({ dbPath: paths.archiveDb, now });
    return state.store;
  };
  // A pass gives the event loop turns in the middle of its work. A stop() that
  // comes in one of them is carried out when the pass next waits for something
  // (gbrain, the relay, the gap between writes) or ends: exactly where it
  // would land if the pass gave no turns. So a page the pass is making is
  // still sent, and the pass does not go on to the one after it. No more turns
  // are given until then, and none at all once AlphaClaw shuts down: its
  // server is closing, and a second signal ends the process at once, so the
  // page has to be on its way before that signal can be handled.
  const giveTurn = async () => {
    if (state.stopLater || state.shuttingDown) return;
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
    const slice = createSlicer(giveTurn);
    const unchecked = [];
    for (const conversation of Array.isArray(list) ? list : []) {
      await slice();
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
      } else if (!state.unchecked && stored.state === "idle" && archive.listParts(stored.conversationId).some((row) => !row.frozen && !isProven(row))) {
        unchecked.push(stored.conversationId);
      }
    }
    state.unchecked ||= new Set(unchecked);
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
      savedAt: now(),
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
    store().updatePart(conversation.conversationId, part.part, { requestPending: false, requestId: null });
    backoff(conversation, outcome.code || "gbrain_failed");
    noteError(outcome.code || "gbrain_failed");
    return "stop";
  };

  // A part's page as the brain holds it. It is this conversation's only when
  // its frontmatter says so. problem: gbrain did not say what the page holds.
  const readPage = async (conversation, slug) => {
    const result = await waitOn(gbrain.getPage(slug));
    const outcome = classifyWrite(result);
    if (outcome.gbrainCode === "page_not_found") return { ours: false };
    if (outcome.kind !== "committed" || !result.json?.revision) return { ours: false, problem: outcome };
    const conversationId = result.json.frontmatter?.conversation_id;
    return {
      ours: conversationId !== undefined && String(conversationId) === String(conversation.conversationId),
      revision: String(result.json.revision),
      body: String(result.json.compiled_truth || "") + "\n" + String(result.json.timeline || ""),
    };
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

  // Reads back a write gbrain may have accepted. "done": it landed, or gbrain
  // does not know it.
  const settleRequest = async (conversation, row) => {
    const result = await waitOn(gbrain.readWriteRequest(row.requestId));
    const outcome = classifyWrite(result);
    if (outcome.gbrainCode === "not_found") {
      store().updatePart(conversation.conversationId, row.part, { requestPending: false });
      return "done";
    }
    if (outcome.kind === "missing") {
      noteMissing();
      return "stop";
    }
    if (outcome.kind === "busy") {
      backoff(conversation, outcome.code);
      return "stop";
    }
    if (outcome.kind !== "pending" && outcome.kind !== "committed") warn("write request for " + row.slug + " ended " + describeRun(result));
    return settleOutcome(conversation, row, row.slug, outcome, row.pendingHash);
  };

  // Stores a part's entries together with the page that holds them: the page
  // to send, or null when that is the one already saved.
  const bookPart = (conversation, part, slug, markdown, hash) =>
    store().bookPart({
      conversationId: conversation.conversationId,
      part: part.part,
      slug,
      entryIds: part.entryIds,
      closed: part.closed,
      pendingMarkdown: markdown,
      pendingHash: markdown && hash,
      pageProof: proofOf(part.entryIds, hash),
    });

  // page.isBehind() reads the secrets and tells whether there are any the page
  // was not cleaned with; page.clean() cleans it again, and gives up on
  // secrets that keep changing. page.render() gives its bytes. All of it is
  // asked right before every put, with nothing awaited in between, and before
  // anything of the page is stored. A page that is not sent (refused, over
  // budget) stays stored: it can be the only copy left of a message. It is
  // marked open before the put, so a restart meanwhile reads it back.
  const writePart = async (conversation, slug, secrets, page) => {
    for (let attempt = 0; attempt < 2; ) {
      if (page.isBehind()) {
        if (await page.clean()) continue;
        return "behind";
      }
      const { part } = page;
      const markdown = page.render();
      const hash = hashPage(markdown);
      const stored = currentPart(conversation, part);
      if (stored?.requestId && stored.pendingHash !== hash) {
        // A version before 0.10.427 did not mark a write it was cut off from.
        if (!page.isSettled(stored.requestId) && (await settleRequest(conversation, stored)) !== "done") return "stop";
        store().updatePart(conversation.conversationId, part.part, { requestId: null });
        continue;
      }
      if (stored?.savedHash === hash) {
        bookPart(conversation, part, slug, null, hash);
        return "done";
      }
      const kept = store().transaction(() => {
        bookPart(conversation, part, slug, markdown, hash);
        return !page.isBehind();
      });
      if (!kept) continue;
      const residue = findSecretResidue(markdown, { secrets: secrets.secrets });
      if (residue) {
        park(conversation, "masked_refused");
        warn("page " + slug + " refused: it still matched the secret scanner (" + residue + ") after masking; nothing was written");
        return "stop";
      }
      const current = currentPart(conversation, part);
      if (overBudget(conversation, markdown, current.savedBytes)) return "stop";
      const requestId = current.requestId || crypto.randomUUID();
      store().updatePart(conversation.conversationId, part.part, { requestId, requestPending: true });
      const result = await waitOn(gbrain.putPage({ slug, markdown, requestId, expectedRevision: current.revision }));
      const outcome = classifyWrite(result);
      if (outcome.kind !== "committed") log("put " + slug + ": " + describeRun(result) + (result.stderr && outcome.kind !== "pending" ? " " + tail(result.stderr) : ""));
      if (outcome.kind !== "revision_required") return settleOutcome(conversation, part, slug, outcome, hash);
      const found = attempt === 0 ? await readPage(conversation, slug) : null;
      if (!found?.ours) return settleOutcome(conversation, part, slug, { kind: "revision_conflict" }, hash);
      if (!current.savedHash) {
        // This box never wrote this part (archive.db lost or replaced), so the
        // page may hold messages the engine no longer has: it is kept as it
        // is, and entries it does not hold continue on the next part.
        store().updatePart(conversation.conversationId, part.part, {
          entryIds: entriesOnPage(page.entries(), found.body),
          closed: true,
          frozen: true,
          revision: found.revision,
          pendingMarkdown: null,
          pendingHash: null,
          requestId: null,
          requestPending: false,
        });
        log("kept " + slug + " as found (written before this archive.db); new messages continue on the next part");
        return "replan";
      }
      store().updatePart(conversation.conversationId, part.part, { revision: found.revision, requestId: null, requestPending: false });
      attempt += 1;
    }
    return "stop";
  };

  // The conversation's parts, each listing only entries its page holds
  // (held.js), so every other entry is planned again. Rows without a proof are
  // from an older version, which stored a plan before its pages. One whose
  // sources are all there is rendered whole anyway, except by a quiet pass; any
  // other is checked against its page, and dropped when there is none.
  // Null when the pass ends here.
  const provenParts = async ({ conversation, sourcesById, pass, quiet, slice }) => {
    const rows = [];
    for (const row of store().listParts(conversation.conversationId)) {
      await slice();
      // An older version that refused a page forgot its open write too, so a
      // page this row knows nothing of can be in the brain.
      const forgotten = row.requestPending ? !row.requestId : !row.savedHash && !row.pendingMarkdown;
      const allThere = !forgotten && row.entryIds.every((id) => sourcesById.has(id));
      if (row.frozen || isProven(row) || (allThere && !(quiet && row.savedHash))) {
        rows.push(row);
        continue;
      }
      const page = row.pendingMarkdown ? { ours: true, body: row.pendingMarkdown } : await readPage(conversation, row.slug);
      if (page.problem) {
        waitForPage(conversation, row.slug, page.problem);
        return null;
      }
      // A page removed from the brain is not brought back by a quiet pass.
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
        if (source) sources.set(id, { key: source.block ?? keyOf(source.heading), block: source.block });
      }
      const blockOf = (id) => toEntry(sourcesById.get(id)[0], pass).entry?.block;
      const entryIds = page.ours ? heldEntries({ entryIds: row.entryIds, sources, blockOf, page: page.body }) : [];
      // A page that is not ours any more, or that this box has no hash for, is
      // kept as found.
      const frozen = !page.ours || !(row.savedHash || row.pendingMarkdown);
      // A page that moved past the revision this box last wrote was changed by
      // someone else (its next write then waits for Retry), unless a write of
      // this box was forgotten.
      const revision = forgotten || !row.revision ? page.revision : null;
      const fields = {
        entryIds,
        pageProof: proofOf(entryIds, row.pendingHash || row.savedHash),
        requestPending: false,
        ...(frozen ? { frozen: true, closed: true } : {}),
        ...(revision ? { revision } : {}),
      };
      store().updatePart(conversation.conversationId, row.part, fields);
      log("checked what " + row.slug + " holds: " + entryIds.length + " of " + row.entryIds.length + " planned entries");
      rows.push({ ...row, ...fields });
    }
    return rows;
  };

  const waitForPage = (conversation, slug, outcome) => {
    if (outcome.kind === "missing") return noteMissing();
    if (outcome.kind === "stop") return park(conversation, outcome.code);
    const code = outcome.kind === "busy" ? outcome.code : "gbrain_failed";
    backoff(conversation, code);
    if (code !== "gbrain_busy") noteError(code);
    log("could not read " + slug + " to see which messages it holds; its conversation waits");
  };

  // Every secret read since the tick started. A masker without forPass reads
  // them for every text, so its pages are never behind.
  const startSecrets = () =>
    typeof maskText.forPass === "function"
      ? maskText.forPass()
      : {
          read: () => 0,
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

  // The conversation's entries, cleaned with the secrets as they are at the
  // start of the pass, except those no page needs: a closed part made from
  // the same as its saved page (unchanged), and a closed part that has lost
  // sources or was kept as found, which stays as last written. Null when the
  // pass ends here.
  const readEntries = async ({ conversation, boxAgent, messages, sessionRows, secrets, quiet, slice }) => {
    const secretsRead = secrets.read();
    const secretsDigest = secrets.digest();
    const pass = { maskText: secrets.masker() };
    const known = savedFrom.get(conversation.conversationId) || new Map();
    savedFrom.set(conversation.conversationId, known);
    const sources = [];
    const sourcesById = new Map();
    for (const source of listSources({ boxAgent, messages, sessionRows })) {
      source.digest = digestSource(source);
      sources.push(source);
      if (sourcesById.has(source.id)) sourcesById.get(source.id).push(source);
      else sourcesById.set(source.id, [source]);
      await slice();
    }
    const stored = await provenParts({ conversation, sourcesById, pass, quiet, slice });
    if (!stored) return null;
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
      await slice();
    }
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    const cleanedWith = new Map();
    const isBehind = (part) => secrets.read() > (cleanedWith.get(part.part) ?? secretsRead);
    return {
      entries: () => entries.map((entry) => byId.get(entry.id)).filter(Boolean),
      stored,
      unchanged,
      render: (part) => renderPage({ conversation, part: part.part, entries: part.entryIds.map((id) => byId.get(id)) }),
      partEntries: (part) => part.entryIds.map((id) => byId.get(id)).filter(Boolean),
      isBehind,
      // Cleans a part's messages again from their sources, with every secret
      // read so far.
      cleanAgain: async (part) => {
        const count = secrets.read();
        const every = { maskText: secrets.masker() };
        for (const id of part.entryIds) {
          byId.set(id, toEntry(sourceOf.get(id), every).entry);
          await slice();
        }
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

  // Returns "stopped" when the archive was stopped while it read or sent
  // something, and "again" when a secret appeared during the pass: it can be on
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
    const settled = new Set();
    let wrote = again;
    let read;
    try {
      const { agentName } = getAuth();
      const messages = await readEngineMessages(conversation.conversationId, slice);
      // The default session plus one per lane the peer used (GST-2090);
      // lane rows get the lane in their id so two sessions never collide.
      const sessionRows = [];
      if (conversation.boxAgent) {
        const base = "agent:" + resolveAgentId() + ":" + kRelaySessionPrefix + conversation.relayPeer.toLowerCase();
        sessionRows.push(...(await readSession(base, slice)));
        for (const lane of getBridgeStore()?.lanesForSender?.(conversation.relayPeer) || []) {
          for (const row of await readSession(base + ":lane-" + lane, slice)) sessionRows.push({ ...row, id: row.id ? lane + ":" + row.id : row.id });
        }
      }
      if (stopped()) return "stopped";
      // A stop that comes while a page or a write is looked up does not end the
      // pass before the page it makes is sent.
      for (const row of store().listParts(conversation.conversationId)) {
        if (!row.requestPending || !row.requestId) continue;
        if ((await settleRequest(conversation, row)) !== "done") return;
        settled.add(row.requestId);
      }
      read = await readEntries({ conversation, boxAgent: conversation.boxAgent ? agentName : null, messages, sessionRows, secrets, quiet, slice });
    } catch (error) {
      backoff(conversation, "relay_read_failed");
      warn("could not read conversation " + conversation.conversationId + ": " + tail(error?.message || error));
      return;
    }
    if (!read) return;
    const baseSlug = conversationSlug(conversation);
    let plan = planParts({ storedParts: read.stored, entries: read.entries() });
    for (let index = 0; index < plan.length; index += 1) {
      let part = plan[index];
      if (read.unchanged.has(part.part)) continue;
      await slice();
      const slug = partSlug(baseSlug, part.part);
      const row = currentPart(conversation, part);
      if (row?.frozen) continue;
      if (!part.complete && !row.pendingMarkdown) {
        if (part.changed) store().updatePart(conversation.conversationId, part.part, { closed: part.closed });
        continue;
      }
      const isSaved = (markdown) => hashPage(markdown) === row?.savedHash;
      let markdown = part.complete ? read.render(part) : row.pendingMarkdown;
      if (isSaved(markdown)) {
        if (part.changed || row.pendingMarkdown || !isProven(row)) bookPart(conversation, part, slug, null, row.savedHash);
        read.noteSaved(part, row.savedHash);
        continue;
      }
      if (quiet && row?.savedHash && !part.changed && !row.pendingMarkdown) continue;
      if (wrote) await waitOn(sleep(kWriteGapMs));
      let cleanings = 0;
      const page = {
        get part() {
          return part;
        },
        entries: () => read.partEntries(part),
        isSettled: (requestId) => settled.has(requestId),
        isBehind: () => part.complete && read.isBehind(part),
        clean: async () => {
          if (cleanings === kMaxCleanings) {
            warn("page " + slug + " waits for the next tick: the settings changed again each of the " + kMaxCleanings + " times it was cleaned");
            return false;
          }
          cleanings += 1;
          await read.cleanAgain(part);
          // Its messages can be longer now. What does not fit any more goes to
          // the next page.
          if (part.changed && partBytes(read.partEntries(part)) > kPartMaxBytes) {
            plan = planParts({ storedParts: store().listParts(conversation.conversationId), entries: read.entries() });
            part = plan[index];
          }
          markdown = read.render(part);
          return true;
        },
        render: () => {
          if (part.complete) return markdown;
          secrets.read();
          return remaskPage(markdown, { maskText: secrets.masker(), secrets: secrets.secrets });
        },
      };
      const outcome = await writePart(conversation, slug, secrets, page);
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
      ...(wrote || settled.size ? { lastSavedAt: now() } : {}),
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

  const isEligible = (conversation) => {
    if (conversation.state !== "due") return true;
    const at = now();
    return at - conversation.lastActivityAt >= kDebounceMs || (conversation.dirtySince && at - conversation.dirtySince >= kBusyCapMs);
  };

  // Nothing happened in the conversation since its last pass, and it is past
  // the hourly second looks. Read from its row, so a check that failed, waited
  // for Retry or was cut off by a restart is still quiet when it is tried again.
  const isQuiet = (conversation) => !conversation.dirtySince && now() - conversation.lastActivityAt >= kRevisitWindowMs;

  const tick = async () => {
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
      const secrets = startSecrets();
      const work = store().listWorkable(now()).filter(isEligible).slice(0, kBatchMax).map((conversation) => ({ conversation, quiet: isQuiet(conversation) }));
      for (const id of state.unchecked) {
        if (work.length === kBatchMax) break;
        const conversation = store().getConversation(id);
        if (conversation.state === "idle") work.push({ conversation, quiet: true });
        else state.unchecked.delete(id);
      }
      const again = [];
      for (const [index, item] of work.entries()) {
        if (state.stopped || state.phase !== "ready") break;
        if (index) await waitOn(sleep(kWriteGapMs));
        const outcome = await processConversation(item.conversation, { secrets, quiet: item.quiet });
        if (outcome === "stopped") return;
        if (outcome === "again") again.push(item);
      }
      // One more pass, after everything else, finds a secret that appeared
      // during the first. One that appears during that pass waits for the next
      // tick with something new, so the conversation always gets done.
      for (const { conversation, quiet } of again) {
        settleStop();
        if (state.stopped || state.phase !== "ready") break;
        if ((await processConversation(conversation, { secrets, quiet, again: true })) === "stopped") return;
      }
      if (state.phase === "ready") await commitBatch();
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

  const beginShutdown = () => {
    state.shuttingDown = true;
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

  return { start, stop, beginShutdown, retry, getStatus, _internal: { tick, scan, checkAvailability, processConversation, commitBatch, state, store } };
};

module.exports = { createRelayBrainArchive, classifyWrite };
