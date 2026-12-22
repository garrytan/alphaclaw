const crypto = require("crypto");
const { buildHistoryMessages, cutHistoryMessageId, readWholeHistoryText } = require("../../chat/history");
const { kMaxLongTextChars } = require("../mcp-tools");
const { openArchiveStore } = require("./store");
const { createGbrainRunner, resolveGbrainBin } = require("./gbrain");
const { byTime, digestPart, digestSource, listSources, toEntry, renderPage, planParts, hashPage, remaskPage, conversationSlug, partSlug } = require("./render");
const { findSecretResidue } = require("./privacy");
const { kRelaySessionPrefix, kRelayWithheldText } = require("../constants");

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
const kMaxRebuilds = 3;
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

const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

const createSlicer = () => {
  let startedAt = performance.now();
  return async () => {
    if (performance.now() - startedAt < kSliceMs) return;
    await nextTurn();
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
    store: null,
    lastScanError: null,
  };

  const log = (line) => logger.log("[relay-archive] " + line);
  const warn = (line) => logger.warn("[relay-archive] " + line);
  const cutAnswersWarned = new Set();
  const tail = (text) => String(maskText(String(text || "")) || "").trim().split("\n").slice(-3).join(" | ").slice(-300);
  const store = () => {
    if (!state.store) state.store = openArchiveStore({ dbPath: paths.archiveDb, now });
    return state.store;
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
    for (const conversation of Array.isArray(list) ? list : []) {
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
      }
    }
  };

  const readEngineMessages = async (conversationId, slice) => {
    const messages = [];
    let before = null;
    for (let page = 0; page < kTranscriptPagesMax; page += 1) {
      const result = await conversations.transcript(conversationId, { before, limit: kTranscriptPageSize, strict: true });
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
      const history = await requestGateway("chat.history", { sessionKey, limit: kHistoryPageSize, ...(cursor ? { cursor } : {}) }, kHistoryTimeoutMs);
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
      const whole = await readWholeHistoryText({ requestGateway, sessionKey, row, maxChars: kMaxLongTextChars, timeoutMs: kHistoryTimeoutMs });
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
      ...(row?.pendingHash === hash ? { savedEntries: row.pendingEntries } : {}),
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
      state.phase = "unavailable";
      state.code = "gbrain_missing";
      state.checkedAt = now();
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

  // The page already exists and this box holds no revision for it: read it,
  // and use it only when its frontmatter names this conversation. Null when
  // it could not be read, { missing: true } when the brain has no such page.
  const readOwnPage = async (conversation, slug) => {
    const result = await gbrain.getPage(slug);
    if (resultCode(result.json) === "page_not_found") return { missing: true };
    if (result.exitCode !== 0 || !result.json?.revision) return null;
    const frontmatter = result.json.frontmatter || {};
    if (frontmatter.conversation_id === undefined || String(frontmatter.conversation_id) !== String(conversation.conversationId)) return null;
    return { revision: String(result.json.revision), body: String(result.json.compiled_truth || "") + "\n" + String(result.json.timeline || "") };
  };

  // An entry is on a found page when the page holds its heading up to the
  // author (a status label may have changed since) followed by its body,
  // each place on the page counted for one entry only. Only a heading at
  // the start of a line outside every fence counts: a message that quotes
  // another entry carries that copy inside its own fence.
  const entriesOnPage = async (entries, body, slice = createSlicer()) => {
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
      await slice();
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

  // A put gbrain may have accepted is read back before anything else is
  // decided about its page, so nothing done to the page can lose its receipt.
  // "done": it landed, or gbrain does not know it.
  const settleRequest = async (conversation, part, slug, row) => {
    const result = await gbrain.readWriteRequest(row.requestId);
    const outcome = classifyWrite(result);
    if (outcome.kind === "failed" && outcome.gbrainCode === "not_found") {
      store().updatePart(conversation.conversationId, part.part, { requestPending: false });
      return "done";
    }
    if (outcome.kind === "busy") {
      backoff(conversation, outcome.code);
      return "stop";
    }
    if (outcome.kind !== "pending" && outcome.kind !== "committed") warn("write request for " + slug + " ended " + describeRun(result));
    return settleOutcome(conversation, part, slug, outcome, row.pendingHash);
  };

  // findRefusal(markdown, { stored }) runs on the exact bytes right before
  // every put, with nothing awaited in between. A stored page (its part has
  // lost sources, so it cannot be rendered) that would be refused is masked
  // again with the secrets as they are now: it can be the only copy left of a
  // message.
  const writePart = async (conversation, part, slug, rendered, partEntries, findRefusal) => {
    const stored = !part.complete;
    let current = currentPart(conversation, part);
    let markdown = rendered;
    let hash = hashPage(markdown);
    if (current.savedHash === hash) return "done";
    if (overBudget(conversation, markdown, current.savedBytes)) return "stop";
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (state.stopped) return "stop";
      let residue = findRefusal(markdown, { stored });
      for (let rebuild = 0; residue && stored && rebuild < kMaxRebuilds; rebuild += 1) {
        await nextTurn();
        markdown = remaskPage(markdown, readMasker());
        hash = hashPage(markdown);
        await nextTurn();
        if (state.stopped) return "stop";
        residue = findRefusal(markdown, { stored });
      }
      if (residue) {
        store().updatePart(conversation.conversationId, part.part, { pendingMarkdown: null, pendingHash: null, pendingEntries: null, requestId: null });
        park(conversation, "masked_refused");
        warn("page " + slug + " refused: it still matched the secret scanner (" + residue + ") after masking; nothing was written");
        return "stop";
      }
      const requestId = current.pendingHash === hash && current.requestId ? current.requestId : crypto.randomUUID();
      store().updatePart(conversation.conversationId, part.part, { pendingMarkdown: markdown, pendingHash: hash, requestId, pendingEntries: current.entryIds.length });
      const result = await gbrain.putPage({ slug, markdown, requestId, expectedRevision: current.revision });
      const outcome = classifyWrite(result);
      if (outcome.kind !== "committed") log("put " + slug + ": " + describeRun(result) + (result.stderr && outcome.kind !== "pending" ? " " + tail(result.stderr) : ""));
      if (outcome.kind !== "revision_required") return settleOutcome(conversation, part, slug, outcome, hash);
      if (state.stopped) return "stop";
      const page = attempt === 0 ? await readOwnPage(conversation, slug) : null;
      if (!page?.revision) return settleOutcome(conversation, part, slug, { kind: "revision_conflict" }, hash);
      if (!current.savedHash) {
        // This box never wrote this part (archive.db lost or replaced), so the
        // page may hold messages the engine no longer has: it is kept as it
        // is, and entries it does not hold continue on the next part.
        const onPage = await entriesOnPage(partEntries, page.body);
        store().upsertPart({ conversationId: conversation.conversationId, part: part.part, slug, entryIds: onPage, closed: true });
        store().updatePart(conversation.conversationId, part.part, { frozen: true, revision: page.revision, pendingMarkdown: null, pendingHash: null, requestId: null });
        log("kept " + slug + " as found (written before this archive.db); new messages continue on the next part");
        return "replan";
      }
      store().updatePart(conversation.conversationId, part.part, { revision: page.revision, requestId: null });
      current = currentPart(conversation, part);
    }
    return "stop";
  };

  // How many of a part's entries its page holds: none before it has a page,
  // null when that is unknown (a page from before the counts were kept, or a
  // put whose request id was lost).
  const writtenCount = (row) => {
    if (row.frozen) return row.entryIds.length;
    if (row.pendingMarkdown || (row.requestPending && row.requestId)) return row.pendingEntries;
    if (row.requestPending) return null;
    return row.savedHash ? row.savedEntries : 0;
  };

  // The masker with the secrets as they are now.
  const readMasker = () => (typeof maskText.forPass === "function" ? maskText.forPass() : { maskText, digest: null });

  // The conversation's entries, cleaned, except those no page needs again: a
  // closed part whose sources are what its saved page was made from
  // (unchanged), and a closed part that has lost sources, which stays as last
  // written. The secrets are read once, here, so one that was rotated since
  // the last pass is masked, and the parts it touches are rendered again.
  // Null when the archive stopped meanwhile.
  const readEntries = async ({ conversation, stored, boxAgent, messages, sessionRows, slice }) => {
    const pass = readMasker();
    const sources = [];
    const digestsById = new Map();
    for (const source of listSources({ boxAgent, messages, sessionRows })) {
      sources.push(source);
      const digests = digestsById.get(source.id) || [];
      if (!digests.length) digestsById.set(source.id, digests);
      digests.push(digestSource(source));
      await slice();
      if (state.stopped) return null;
    }
    const sourceDigest = (part, entryIds, savedHash) =>
      pass.digest && digestPart({ conversation, part, sourceDigests: entryIds.map((id) => digestsById.get(id)), secretsDigest: pass.digest, savedHash });
    const unchanged = new Set();
    const skipped = new Set();
    for (const row of stored) {
      await slice();
      if (state.stopped) return null;
      if (!row.closed) continue;
      if (!row.frozen) {
        if (!row.savedHash || row.pendingMarkdown || row.requestPending || writtenCount(row) !== row.entryIds.length) continue;
        if (row.entryIds.every((id) => digestsById.has(id))) {
          if (!row.sourceDigest || row.sourceDigest !== sourceDigest(row.part, row.entryIds, row.savedHash)) continue;
          unchanged.add(row.part);
        }
      }
      for (const id of row.entryIds) skipped.add(id);
    }
    const entries = [];
    for (const source of sources.sort(byTime)) {
      if (skipped.has(source.id)) continue;
      const { entry } = toEntry(source, pass);
      if (entry) entries.push(entry);
      await slice();
      if (state.stopped) return null;
    }
    // findSecretResidue knows a secret only as it is written. When the secrets
    // are not the ones a page was masked with (they changed during this pass,
    // or an earlier pass rendered it), it is also refused for a disguised copy
    // of one, which the masker would have withheld.
    const findRefusal = (markdown, { stored }) => {
      const residue = findSecretResidue(markdown, { secrets: collectSecrets() });
      if (residue || !pass.digest) return residue;
      const fresh = maskText.forPass();
      return (stored || fresh.digest !== pass.digest) && fresh.maskText(markdown) === kRelayWithheldText ? "disguised_secret" : null;
    };
    return { entries, unchanged, sourceDigest, findRefusal, pass };
  };

  // A part that has lost sources and whose count is unknown: its page is read
  // once to see which entries it holds, and those it does not are taken off
  // the part and planned again. The page's texts are masked as the entries
  // were for this pass, so a secret rotated since it was saved still compares
  // equal. A page holds the part's first entries, so one before the last found
  // is on it too, whatever else changed in how it is written.
  // Null when a page could not be read: the conversation then waits, with
  // nothing counted.
  const settleUnknownCounts = async (conversation, stored, available, pass, slice) => {
    const rows = [];
    for (const row of stored) {
      if (writtenCount(row) !== null || row.entryIds.every((id) => available.has(id))) {
        rows.push(row);
        continue;
      }
      await slice();
      if (state.stopped) return null;
      const page = row.pendingMarkdown ? { body: row.pendingMarkdown } : await readOwnPage(conversation, row.slug);
      if (!page) {
        backoff(conversation, "gbrain_failed");
        noteError("gbrain_failed");
        warn("could not read " + row.slug + " to see which messages it holds; its conversation waits");
        return null;
      }
      const candidates = row.entryIds.map((id) => available.get(id)).filter((entry) => entry?.block);
      const onPage = new Set(await entriesOnPage(candidates, remaskPage(page.body || "", pass), slice));
      if (state.stopped) return null;
      const lastFound = row.entryIds.findLastIndex((id) => onPage.has(id));
      const entryIds = row.entryIds.filter((id, index) => index <= lastFound || !available.get(id)?.block);
      store().upsertPart({ conversationId: conversation.conversationId, part: row.part, slug: row.slug, entryIds, closed: row.closed });
      const counted = row.pendingMarkdown
        ? { pendingEntries: entryIds.length }
        : { savedEntries: entryIds.length, requestPending: false, ...(!row.savedHash && page.revision ? { frozen: true, revision: page.revision } : {}) };
      store().updatePart(conversation.conversationId, row.part, counted);
      rows.push({ ...row, entryIds, ...counted });
    }
    return rows;
  };

  // A pass that ended early (AlphaClaw stopped) can leave entries planned
  // onto a part whose page was never rendered with them. While they are all
  // still there the plan stands. Once the engine's retention or a session
  // compaction took one of them the part cannot be rendered any more, so the
  // ones no page holds are taken off it and planned again. A part that never
  // had a page takes the parts after it along (they have none either), so the
  // pages keep their numbers in a row.
  const releaseUnwritten = (conversation, stored, available) => {
    const cannotRender = (row) => writtenCount(row) < row.entryIds.length && !row.entryIds.every((id) => available.has(id));
    const lastWritten = stored.findLastIndex((row) => row.frozen || writtenCount(row) !== 0);
    const replanFrom = stored.findIndex((row, index) => index > lastWritten && cannotRender(row));
    return stored
      .map((row, index) => {
        if (!cannotRender(row) && (replanFrom === -1 || index < replanFrom)) return row;
        const entryIds = row.entryIds.slice(0, writtenCount(row));
        store().upsertPart({ conversationId: conversation.conversationId, part: row.part, slug: row.slug, entryIds, closed: row.closed });
        return { ...row, entryIds };
      })
      .filter((row) => row.frozen || row.entryIds.length);
  };

  const processConversation = async (conversation, replans = 0) => {
    const archive = store();
    const slice = createSlicer();
    const stored = archive.listParts(conversation.conversationId);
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
      read = await readEntries({ conversation, stored, boxAgent: conversation.boxAgent ? agentName : null, messages, sessionRows, slice });
    } catch (error) {
      backoff(conversation, "relay_read_failed");
      warn("could not read conversation " + conversation.conversationId + ": " + tail(error?.message || error));
      return;
    }
    if (!read) return;
    const { entries, unchanged, sourceDigest, findRefusal, pass } = read;
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    const counted = await settleUnknownCounts(conversation, stored, byId, pass, slice);
    if (!counted) return;
    const baseSlug = conversationSlug(conversation);
    const plan = planParts({ storedParts: releaseUnwritten(conversation, counted, byId), entries });
    for (const part of plan) {
      if (part.changed) archive.upsertPart({ conversationId: conversation.conversationId, part: part.part, slug: partSlug(baseSlug, part.part), entryIds: part.entryIds, closed: part.closed });
    }
    const noteSaved = (part, row, hash) => {
      if (!part.complete) return;
      const savedEntries = part.entryIds.length;
      const digest = (part.closed && sourceDigest(part.part, part.entryIds, hash)) || null;
      if (digest === row.sourceDigest && savedEntries === row.savedEntries) return;
      store().updatePart(conversation.conversationId, part.part, { sourceDigest: digest, savedEntries });
    };
    let wrote = false;
    for (const part of plan) {
      if (unchanged.has(part.part)) continue;
      await slice();
      if (state.stopped) return;
      const slug = partSlug(baseSlug, part.part);
      let row = archive.getPart(conversation.conversationId, part.part);
      if (row.frozen) continue;
      if (row.requestPending && row.requestId) {
        wrote = true;
        if ((await settleRequest(conversation, part, slug, row)) !== "done" || state.stopped) return;
        row = archive.getPart(conversation.conversationId, part.part);
      }
      const markdown = part.complete
        ? renderPage({ conversation, part: part.part, entries: part.entryIds.map((id) => byId.get(id)) })
        : row.pendingMarkdown;
      if (!markdown) continue;
      const hash = hashPage(markdown);
      if (hash === row.savedHash && !row.requestPending) {
        noteSaved(part, row, hash);
        continue;
      }
      await slice();
      if (state.stopped) return;
      if (wrote) await sleep(kWriteGapMs);
      if (state.stopped) return;
      const outcome = await writePart(conversation, part, slug, markdown, part.entryIds.map((id) => byId.get(id)).filter(Boolean), findRefusal);
      wrote = true;
      if (outcome === "replan" && replans < kMaxReplans) return processConversation(conversation, replans + 1);
      if (outcome !== "done") return;
      noteSaved(part, row, hash);
    }
    if (state.stopped) return;
    archive.updateConversation(conversation.conversationId, {
      state: "idle",
      code: null,
      attempts: 0,
      nextAttemptAt: now(),
      dirtySince: null,
      ...(wrote ? { lastSavedAt: now() } : {}),
    });
  };

  const commitBatch = async () => {
    if (state.commitStopped || now() < state.commitRetryAt || !state.checkout) return;
    const archive = store();
    const pagePaths = archive.listCommits(kCommitBatchMax);
    if (!pagePaths.length) return;
    const result = await gbrain.commitPush({
      checkout: state.checkout,
      message: "relay archive: " + pagePaths.length + " page" + (pagePaths.length === 1 ? "" : "s"),
      paths: pagePaths,
    });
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

  const closeStore = () => {
    try {
      state.store?.close();
    } catch {}
    state.store = null;
  };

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
      const workable = store().listWorkable(now()).filter(isEligible).slice(0, kBatchMax);
      for (const [index, conversation] of workable.entries()) {
        if (state.stopped || state.phase !== "ready") break;
        if (index) await sleep(kWriteGapMs);
        await processConversation(conversation);
      }
      if (state.phase === "ready" && !state.stopped) await commitBatch();
    } catch (error) {
      warn("tick failed: " + tail(error?.message || error));
    } finally {
      state.running = false;
      // A gbrain run that ended after stop() still recorded its outcome.
      if (state.stopped) closeStore();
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

  const stop = () => {
    state.stopped = true;
    if (state.timer) clearTimer(state.timer);
    state.timer = null;
    closeStore();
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
