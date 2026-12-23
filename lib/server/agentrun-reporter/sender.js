// The send loop of AlphaClaw's AgentRun reporters (GST-2907): queue rows
// become AgentRun SDK runs (start, events, complete) in one burst after the
// turn ended, or, for a live row, start and event batches while the run goes
// on and the completion once it ended. Bodies are built at the first send
// attempt and stored (a live row's batches by the source, as they come), so
// a retry, a crash or a restart resends the same bytes under the same keys
// and AgentRun answers with the run it already has. A run is never restarted
// under a new key; a live run AgentRun expired is reported once more, as a
// finished run, under <key>:final. Log lines: [alphaclaw] agentrun-reporter
// <code> ..., codes documented in docs/designs/agentrun-reporter.md.
const crypto = require("crypto");
const { agentDefinition, startBody, eventBatches, completeBody } = require("./bodies");

const kBackoffBaseMs = 15000;
const kBackoffMaxMs = 10 * 60 * 1000;
const kAuthPauseMs = 60 * 60 * 1000;
const kRefusalLogEveryMs = 60 * 60 * 1000;
const kArchiveRetryMs = 60 * 60 * 1000;

const hashOf = (value) => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);
const backoffMs = (attempts, random = Math.random) =>
  Math.min(kBackoffMaxMs, kBackoffBaseMs * 2 ** Math.max(0, attempts - 1)) * (0.75 + random() * 0.5);

// Brings an agent AgentRun already has (got, its GET answer) to definition.
// AgentRun keeps an agent's description from its creation, and 0.1.0-beta.41
// its name too, refusing the whole edit: the rest is then sent under the name
// it has, and the answer says nameKept.
const updateAgent = async ({ client, token, path, got, definition }) => {
  const current = got.body?.definition || {};
  const restMatches = current.sdk?.runtime === definition.sdk.runtime && current.learning === definition.learning;
  if (restMatches && current.name === definition.name) return got;
  const put = (name) =>
    client.call({
      method: "PUT",
      path: `${path}/definition`,
      token,
      ifMatch: got.etag,
      body: { definition: { ...definition, name, description: String(current.description ?? definition.description) } },
    });
  const answer = await put(definition.name);
  if (answer.kind !== "refused" || answer.code !== "input_invalid" || current.name === definition.name) return answer;
  const kept = restMatches ? got : await put(current.name);
  return { ...kept, nameKept: kept.kind === "ok" };
};

const createSender = ({
  outbox,
  client,
  token,
  getRuntime,
  contentAllowed = () => false,
  agentNameOf = (row) => row.agent_name,
  allow = async () => true,
  startFieldsOf = () => ({}),
  now = () => Date.now(),
  random = Math.random,
  logger = console,
  source = "openclaw",
}) => {
  const runTokens = new Map();
  let pausedUntil = 0;
  let lastAuthLogAt = 0;

  const log = (line) => logger.warn?.(`[alphaclaw] agentrun-reporter ${line}`);

  const pauseForAuth = (op) => {
    pausedUntil = now() + kAuthPauseMs;
    if (now() - lastAuthLogAt >= kAuthPauseMs) {
      lastAuthLogAt = now();
      log(`token_rejected op=${op} source=${source} fix=check the reporter's AgentRun token (rows kept, retried in 1h)`);
    }
  };

  const retryLater = (row, result, op) => {
    const attempts = Number(row.attempts || 0) + 1;
    outbox.update(row.id, { attempts, next_attempt_at: now() + backoffMs(attempts, random), last_error: `${op}:${result.code || result.status}` });
  };

  // AgentRun refused an agent for good (an invalid definition, an id it keeps
  // for another agent, a runtime it will not run): that agent's turns are
  // dropped instead of retried, with one log line per agent per hour.
  const refusals = new Map();
  const refuse = (row, result, op) => {
    outbox.update(row.id, { state: "dropped", last_error: `${op}:${result.code || result.status}` });
    const seen = refusals.get(row.agent_key);
    if (seen && now() - seen.loggedAt < kRefusalLogEveryMs) {
      seen.unlogged += 1;
      return;
    }
    refusals.set(row.agent_key, { loggedAt: now(), unlogged: 0 });
    log(
      `agent_refused op=${op} source=${source} agent=${row.agent_key} code=${result.code || result.status} count=${1 + (seen?.unlogged || 0)} (turns for this agent are dropped, not retried) fix=check ALPHACLAW_AGENTRUN_RUNTIME and the agent in AgentRun`,
    );
  };

  const drop = (row, result, op) => {
    outbox.update(row.id, { state: "dropped", last_error: `${op}:${result.code || result.status}` });
    log(`row_dropped op=${op} source=${source} code=${result.code || result.status} count=1 (gone; not retried)`);
  };

  // Resolves the AgentRun agent for a row: { id }, or { outcome } when the
  // row was rescheduled, paused or dropped. A runtime or name change updates the agent's
  // definition (updateAgent).
  // Runs already started keep their runtime: AgentRun answers a repeated
  // start key before it checks the runtime.
  const ensureAgent = async (row) => {
    const runtime = getRuntime();
    const definition = agentDefinition({ agentId: row.agent_key, name: agentNameOf(row), description: row.agent_description, runtime });
    const definitionHash = hashOf(definition);
    const known = outbox.agentOf(row.agent_key);
    if (known && known.definition_hash === definitionHash) return { id: known.agent_id };
    const path = `/agents/${encodeURIComponent(row.agent_key)}`;
    const got = await client.call({ method: "GET", path, token });
    if (got.kind === "auth") return pauseForAuth("agent"), { outcome: "paused" };
    if (got.kind === "ok") {
      const put = await updateAgent({ client, token, path, got, definition });
      if (put.kind === "auth") return pauseForAuth("agent"), { outcome: "paused" };
      if (put.kind === "refused") return refuse(row, put, "agent_update"), { outcome: "dropped" };
      if (put.kind !== "ok") return retryLater(row, put, "agent_update"), { outcome: "retry" };
      if (put.nameKept) log(`agent_name_kept op=agent source=${source} agent=${row.agent_key} (AgentRun keeps an agent's name from its creation; turns are sent as usual)`);
      const agentId = String(got.body?.agent_id || row.agent_key);
      outbox.saveAgent({ agentKey: row.agent_key, agentId, runtime, definitionHash });
      return { id: agentId };
    }
    if (got.kind === "refused") return refuse(row, got, "agent"), { outcome: "dropped" };
    if (got.kind !== "not_found") return retryLater(row, got, "agent"), { outcome: "retry" };
    const made = await client.call({
      method: "POST",
      path: "/agents",
      token,
      body: { definition },
      idempotencyKey: `alphaclaw-agent:${row.agent_key}:${definitionHash}`,
    });
    if (made.kind === "auth") return pauseForAuth("agent"), { outcome: "paused" };
    // agent_exists after a not_found read: another writer may have just made
    // it (read it again on the next pass), or AgentRun holds the id for an
    // agent it will not show (refused for good).
    if (made.code === "agent_exists") {
      const again = await client.call({ method: "GET", path, token });
      if (again.kind === "auth") return pauseForAuth("agent"), { outcome: "paused" };
      if (again.kind === "not_found") return refuse(row, made, "agent_create"), { outcome: "dropped" };
      return retryLater(row, made, "agent_create"), { outcome: "retry" };
    }
    if (made.kind === "refused") return refuse(row, made, "agent_create"), { outcome: "dropped" };
    if (made.kind !== "ok") return retryLater(row, made, "agent_create"), { outcome: "retry" };
    const agentId = String(made.body?.agent_id || row.agent_key);
    outbox.saveAgent({ agentKey: row.agent_key, agentId, runtime, definitionHash });
    return { id: agentId };
  };

  // plain: without the fields only an AgentRun with features.sdk_runs takes.
  const buildStart = (row, { plain = false } = {}) =>
    JSON.stringify({
      ...startBody({ runtime: getRuntime(), input: row.input_text, model: row.model, extra: plain ? {} : startFieldsOf(row) }),
      ...(plain ? {} : JSON.parse(row.start_fields_json || "{}")),
    });
  const buildComplete = (row) =>
    JSON.stringify(
      completeBody({
        status: row.status,
        answer: row.contents === 1 ? row.answer_text : "",
        error: row.error_text,
        model: row.model,
        sessionLabel: row.session_label,
        usage: JSON.parse(row.usage_json || "null"),
        evidenceComplete: row.evidence_complete === 1,
      }),
    );
  const buildBodies = (row) => {
    const contents = row.contents === 1;
    return {
      start_body: buildStart(row),
      batches_json: JSON.stringify(
        eventBatches({
          rowId: `${row.source}-${row.id}`,
          sessionLabel: row.session_label,
          texts: contents ? JSON.parse(row.texts_json || "[]") : [],
          tools: JSON.parse(row.tools_json || "[]"),
        }),
      ),
      complete_body: buildComplete(row),
    };
  };

  const startRun = async (row, agentId) => {
    const result = await client.call({
      method: "POST",
      path: `/agents/${encodeURIComponent(agentId)}/sdk-runs`,
      token,
      body: row.start_body,
      idempotencyKey: `alphaclaw:${row.source}:${row.source_run_id}${row.key_suffix || ""}`,
    });
    if (result.kind === "ok" && result.body?.run_id && result.body?.token) {
      runTokens.set(row.id, String(result.body.token));
      if (row.agentrun_run_id !== result.body.run_id) outbox.update(row.id, { agentrun_run_id: String(result.body.run_id) });
      row.agentrun_run_id = String(result.body.run_id);
    }
    return result;
  };

  // One row through start, events and complete. Returns "sent" | "retry" |
  // "dropped" | "expired" | "ended" | "paused" | "live" (a live row's run is
  // still going: started, its stored batches sent, no completion yet). A
  // start AgentRun refuses for its runtime created no run under that key, so
  // the row is rebuilt for the agent's current runtime and started again once
  // in the same pass; one it refuses for an unknown field (an AgentRun
  // without features.sdk_runs) is rebuilt once without started_at, title and
  // labels. A start refused because the reporter's own agent was archived (a
  // removed cron job whose last runs were still queued) unarchives it and
  // starts again once.
  const sendRow = async (row, rebuilt = false, unarchived = false, plain = false) => {
    // Content permission is checked again at every send: a job taken off the
    // allowlist while its turns wait in the queue sends none of them. The row
    // is dropped, never rebuilt, because a rebuilt start under the same key
    // would not match a start AgentRun may already hold.
    if (row.contents === 1 && !contentAllowed(row)) {
      outbox.update(row.id, { state: "dropped", last_error: "content_revoked" });
      runTokens.delete(row.id);
      log(`content_revoked op=send source=${source} agent=${row.agent_key} count=1 (contents no longer allowed for this job; this turn is not sent)`);
      return "dropped";
    }
    const live = row.live === 1;
    const ended = row.ended !== 0;
    if (row.start_body === null || row.start_body === undefined) {
      const built = live ? { start_body: buildStart(row, { plain }) } : buildBodies(row);
      Object.assign(row, built);
      outbox.update(row.id, built);
    }
    if (live && ended && (row.complete_body === null || row.complete_body === undefined)) {
      row.complete_body = buildComplete(row);
      outbox.update(row.id, { complete_body: row.complete_body });
    }
    const agent = await ensureAgent(row);
    if (!agent.id) return agent.outcome;
    const agentId = agent.id;
    if (!runTokens.has(row.id)) {
      const started = await startRun(row, agentId);
      if (started.kind === "auth") return pauseForAuth("start"), "paused";
      if (started.kind === "not_found") {
        outbox.forgetAgent(row.agent_key);
        return retryLater(row, started, "start"), "retry";
      }
      if (started.code === "input_invalid" && /runtime/i.test(started.message) && !row.agentrun_run_id) {
        const cleared = live ? { start_body: null } : { start_body: null, batches_json: null, complete_body: null };
        outbox.update(row.id, cleared);
        outbox.forgetAgent(row.agent_key);
        if (rebuilt) return refuse(row, started, "start_runtime"), "dropped";
        Object.assign(row, cleared);
        return sendRow(row, true, unarchived, plain);
      }
      if (started.code === "input_invalid" && /unknown sdk request field/i.test(started.message) && !row.agentrun_run_id && !plain) {
        const start = buildStart(row, { plain: true });
        if (start !== row.start_body) {
          row.start_body = start;
          outbox.update(row.id, { start_body: start });
          return sendRow(row, rebuilt, unarchived, true);
        }
      }
      if (started.code === "agent_archived" && String(row.agent_key).startsWith("openclaw-") && !unarchived) {
        const back = await client.call({ method: "POST", path: `/agents/${encodeURIComponent(agentId)}/unarchive`, token });
        if (back.kind === "auth") return pauseForAuth("unarchive"), "paused";
        if (back.kind !== "ok") return retryLater(row, back, "unarchive"), "retry";
        log(`agent_unarchived op=start source=${source} agent=${row.agent_key} (a queued run arrived for an archived agent)`);
        return sendRow(row, rebuilt, true, plain);
      }
      if (started.kind === "retry") return retryLater(row, started, "start"), "retry";
      if (started.kind !== "ok") return drop(row, started, "start"), "dropped";
    }
    const runToken = runTokens.get(row.id);
    const runPath = `/sdk-runs/${encodeURIComponent(row.agentrun_run_id)}`;
    const batches = JSON.parse(row.batches_json || "[]");
    for (let index = Number(row.batches_sent || 0); index < batches.length; index += 1) {
      const result = await client.call({ method: "POST", path: `${runPath}/events`, token: runToken, body: batches[index] });
      if (result.kind === "auth") {
        runTokens.delete(row.id);
        return retryLater(row, result, "events"), "retry";
      }
      if (result.kind === "ended") return endedElsewhere(row, "events"), "ended";
      if (result.kind === "expired") return expire(row), "expired";
      if (result.kind === "retry") return retryLater(row, result, "events"), "retry";
      if (result.kind !== "ok") return drop(row, result, "events"), "dropped";
      outbox.update(row.id, { batches_sent: index + 1 });
      row.batches_sent = index + 1;
    }
    if (!ended) return "live";
    const done = await client.call({ method: "POST", path: `${runPath}/complete`, token: runToken, body: row.complete_body });
    if (done.kind === "auth") {
      runTokens.delete(row.id);
      return retryLater(row, done, "complete"), "retry";
    }
    if (done.kind === "ended") return endedElsewhere(row, "complete"), "ended";
    if (done.kind === "expired") return expire(row), "expired";
    if (done.kind === "retry") return retryLater(row, done, "complete"), "retry";
    if (done.kind !== "ok") return drop(row, done, "complete"), "dropped";
    outbox.update(row.id, { state: "sent", last_error: "" });
    runTokens.delete(row.id);
    return "sent";
  };

  // Starts a row's run and sends nothing else, for a turn that is still
  // running (the Capy reporter's live turns). Returns { outcome: "started",
  // runToken } or the outcome that stopped it; a later sendRow sends the
  // events and completion under the same start key.
  const startOnly = async (row) => {
    if (!token || now() < pausedUntil) return { outcome: "paused" };
    if (row.contents === 1 && !contentAllowed(row)) return { outcome: "dropped" };
    if (row.start_body === null || row.start_body === undefined) {
      Object.assign(row, buildBodies(row));
      outbox.update(row.id, { start_body: row.start_body, batches_json: row.batches_json, complete_body: row.complete_body });
    }
    const agent = await ensureAgent(row);
    if (!agent.id) return { outcome: agent.outcome };
    if (!runTokens.has(row.id)) {
      const started = await startRun(row, agent.id);
      if (started.kind === "auth") return pauseForAuth("start"), { outcome: "paused" };
      if (started.kind === "not_found") outbox.forgetAgent(row.agent_key);
      if (started.kind === "retry" || started.kind === "not_found") return retryLater(row, started, "start"), { outcome: "retry" };
      if (!runTokens.has(row.id)) return drop(row, started, "start"), { outcome: "dropped" };
    }
    return { outcome: "started", runToken: runTokens.get(row.id) };
  };

  // A live row keeps its data and is reported once more as a finished run
  // when its run ends, under <key>:final (a new AgentRun run); any other row
  // is not resent.
  const expire = (row) => {
    runTokens.delete(row.id);
    if (row.live === 1) {
      outbox.update(row.id, {
        live: 0,
        key_suffix: ":final",
        start_body: null,
        batches_json: null,
        complete_body: null,
        batches_sent: 0,
        tools_batched: 0,
        agentrun_run_id: null,
        last_error: "not_continuable",
      });
      log(`run_expired op=send source=${source} live=1 count=1 (AgentRun's window passed while the run was live; reported again under :final when it ends)`);
      return;
    }
    outbox.update(row.id, { state: "expired", last_error: "not_continuable" });
    log(`run_expired op=send source=${source} count=1 (AgentRun's 1-hour window passed; recorded there as unknown, not resent)`);
  };

  // AgentRun says the run has ended (someone stopped it in its console, or
  // AgentRun ended it): what it holds stays, and nothing more is sent.
  const endedElsewhere = (row, op) => {
    outbox.update(row.id, { state: "sent", last_error: "run_ended_elsewhere" });
    runTokens.delete(row.id);
    log(
      `run_ended_elsewhere op=${op} source=${source} count=1 (AgentRun says this run has ended; not resent) fix=nothing to do if someone stopped it in AgentRun's console; otherwise check AgentRun's log for why it ended the run`,
    );
  };

  // Sends every due row, oldest first, until one asks to pause. Returns counts.
  // allow is asked right before each row, again when it is retried; a row it
  // refuses is passed over, and what becomes of it is the caller's to decide.
  const sendDue = async ({ limit = 50 } = {}) => {
    const counts = { sent: 0, retry: 0, dropped: 0, expired: 0, ended: 0, paused: 0, live: 0 };
    if (!token || now() < pausedUntil) return counts;
    for (const row of outbox.due(limit)) {
      if (!(await allow(row))) continue;
      let outcome;
      try {
        outcome = await sendRow(row);
      } catch (error) {
        outcome = "retry";
        retryLater(row, { code: "exception" }, "send");
        log(`send_error op=send source=${source} ${String(error?.message || error).slice(0, 200)}`);
      }
      counts[outcome] += 1;
      if (outcome === "paused") break;
    }
    return counts;
  };

  // Archives the agents of removed cron jobs once none of their rows waits
  // in the queue; a failed archive is logged and retried an hour later.
  const archiveDue = async () => {
    let archived = 0;
    if (!token || now() < pausedUntil) return archived;
    for (const entry of outbox.dueArchives()) {
      if (outbox.hasQueued(entry.agent_key)) continue;
      const agentId = outbox.agentOf(entry.agent_key)?.agent_id || entry.agent_key;
      const result = await client.call({ method: "POST", path: `/agents/${encodeURIComponent(agentId)}/archive`, token });
      if (result.kind === "auth") {
        pauseForAuth("archive");
        break;
      }
      if (result.kind === "ok" || result.kind === "not_found") {
        outbox.finishArchive(entry.agent_key);
        outbox.forgetAgent(entry.agent_key);
        archived += 1;
        continue;
      }
      const attempts = Number(entry.attempts || 0) + 1;
      outbox.updateArchive(entry.agent_key, { attempts, nextAttemptAt: now() + kArchiveRetryMs, lastError: `archive:${result.code || result.status}` });
      log(
        `agent_archive_failed op=archive source=${source} agent=${entry.agent_key} code=${result.code || result.status} count=${attempts} (retried in 1h) fix=archive the agent in AgentRun's console if this repeats`,
      );
    }
    return archived;
  };

  return { sendDue, sendRow, startOnly, archiveDue };
};

module.exports = { createSender, updateAgent, backoffMs };
