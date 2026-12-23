// An in-memory AgentRun /v2 for the reporter tests, following AgentRun's own
// rules for SDK runs (packages/serve/src/sdk/runs.ts, checked against a real
// agentrun-serve 0.1.0-beta.41): a repeated start key returns the same run
// and token before any other check; a different body under a key is
// idempotency_mismatch; a runtime other than the agent's is input_invalid;
// event batches are contiguous from 1, exact retries accepted; completion is
// immutable; evidence more than an hour after the start is not_continuable
// "This SDK run expired.", and evidence for a run that ended (completed, or
// stopped in the console: stop()) is not_continuable "This SDK run has
// ended.". GET /capabilities advertises features.sdk_runs only when a test
// sets state.sdkRuns or state.capabilities with it; only then does a start take started_at, title and
// labels (otherwise input_invalid "Unknown SDK request field."), and the
// hour counts from the run's last start or batch instead of its start (this
// fake's model of the upstream change; empty batches keep a run alive).
const crypto = require("crypto");

const createFakeAgentrun = ({ token = "t".repeat(40), now = () => Date.now() } = {}) => {
  const agents = new Map();
  const agentKeys = new Map();
  const runs = new Map();
  const startKeys = new Map();
  const requests = [];
  // loseAnswer: a request on that path is carried out, then the connection
  // drops before its answer (and stays down until the test lifts it).
  // capabilities: the body GET /capabilities answers; sdkRuns: shorthand
  // for { features: { sdk_runs: true } }. With neither set the route answers
  // 404, like a server that does not advertise sdk_runs.
  // renames: whether an edit may change an agent's name. beta.41 refuses it.
  const state = { down: false, failNext: [], loseAnswer: null, capabilities: null, sdkRuns: false, renames: false };
  const sdkRunsOn = () => state.sdkRuns || Boolean(state.capabilities?.features?.sdk_runs);
  const kStartFields = ["started_at", "title", "labels"];
  const expired = (run) => now() > (sdkRunsOn() ? run.activeAt : run.startedAt) + 3600000;
  const error = (status, code, message = code) => ({ status, body: { error: { code, message, retryable: false } } });

  const handle = (method, path, headers, body) => {
    if (state.down) throw new TypeError("fetch failed");
    const index = state.failNext.findIndex((item) => !item.path || item.path.test(path));
    const injected = index < 0 ? null : state.failNext.splice(index, 1)[0];
    if (injected) return injected;
    if (path === "/capabilities" && method === "GET") {
      if (state.capabilities) return { status: 200, body: state.capabilities };
      return state.sdkRuns ? { status: 200, body: { features: { sdk_runs: true } } } : error(404, "not_found");
    }
    const auth = String(headers.authorization || "").replace(/^Bearer /, "");
    let match;
    if ((match = /^\/sdk-runs\/([^/]+)$/.exec(path)) && method === "GET") {
      const run = runs.get(match[1]);
      if (!run) return error(404, "not_found");
      if (auth !== run.token) return error(401, "unauthenticated");
      return { status: 200, body: { run_id: run.id, state: run.completion ? "completed" : run.stopped ? "cancelled" : "running" } };
    }
    if ((match = /^\/sdk-runs\/([^/]+)\/(events|complete)$/.exec(path)) && method === "POST") {
      const run = runs.get(match[1]);
      if (!run) return error(404, "not_found");
      if (auth !== run.token) return error(401, "unauthenticated");
      if (match[2] === "events") {
        const known = run.batches.find((batch) => batch.sequence === body.sequence);
        if (known) return JSON.stringify(known) === JSON.stringify(body) ? { status: 200, body: { accepted: true } } : error(409, "idempotency_mismatch");
        if (run.completion || run.stopped) return error(409, "not_continuable", "This SDK run has ended.");
        if (expired(run)) return error(409, "not_continuable", "This SDK run expired.");
        if (body.sequence !== run.batches.length + 1) return error(409, "idempotency_mismatch");
        const ids = new Set();
        for (const event of [...run.batches.flatMap((batch) => batch.events), ...body.events]) {
          if (event.type === "tool" && event.status === "started") {
            if (ids.has(event.id)) return error(422, "input_invalid", "SDK tool start IDs must be unique within the run.");
            ids.add(event.id);
          }
        }
        run.batches.push(body);
        run.activeAt = now();
        return { status: 200, body: { accepted: true } };
      }
      if (run.completion) return JSON.stringify(run.completion) === JSON.stringify(body) ? { status: 200, body: { accepted: true } } : error(409, "idempotency_mismatch");
      if (run.stopped) return error(409, "not_continuable", "This SDK run has ended.");
      if (expired(run)) return error(409, "not_continuable", "This SDK run expired.");
      run.completion = body;
      return { status: 200, body: { accepted: true } };
    }
    if (auth !== token) return error(401, "unauthenticated");
    if ((match = /^\/agents\/([^/]+)\/sdk-runs$/.exec(path)) && method === "POST") {
      const agent = agents.get(decodeURIComponent(match[1]));
      if (!agent) return error(404, "not_found");
      const key = headers["idempotency-key"];
      const fingerprint = JSON.stringify(body);
      const known = startKeys.get(key);
      if (known) {
        if (known.fingerprint !== fingerprint) return error(409, "idempotency_mismatch");
        const run = runs.get(known.runId);
        return { status: 201, body: { run_id: run.id, agent_id: agent.agent_id, token: run.token } };
      }
      if (agent.archived) return error(409, "agent_archived", "This SDK agent is archived.");
      if (kStartFields.some((field) => field in body) && !sdkRunsOn()) return error(422, "input_invalid", "Unknown SDK request field.");
      if (body.title !== undefined && (typeof body.title !== "string" || body.title.length > 200)) return error(422, "input_invalid", "title");
      if (body.started_at !== undefined && Number.isNaN(Date.parse(body.started_at))) return error(422, "input_invalid", "started_at");
      if (body.runtime !== agent.definition.sdk.runtime) return error(422, "input_invalid", "The SDK runtime must match the registered agent.");
      const id = crypto.randomUUID();
      const run = { id, agentId: agent.agent_id, start: body, token: "ar_sdk_" + crypto.randomBytes(8).toString("hex"), batches: [], completion: null, startedAt: now(), activeAt: now(), stopped: false };
      runs.set(id, run);
      startKeys.set(key, { fingerprint, runId: id });
      return { status: 201, body: { run_id: id, agent_id: agent.agent_id, token: run.token } };
    }
    if ((match = /^\/agents\/([^/]+)\/(archive|unarchive)$/.exec(path)) && method === "POST") {
      const agent = agents.get(decodeURIComponent(match[1]));
      if (!agent) return error(404, "not_found");
      agent.archived = match[2] === "archive";
      return { status: 200, body: agent };
    }
    if ((match = /^\/agents\/([^/]+)\/definition$/.exec(path)) && method === "PUT") {
      const agent = agents.get(decodeURIComponent(match[1]));
      if (!agent) return error(404, "not_found");
      if (body.definition.description !== agent.definition.description) return error(422, "input_invalid", "description is kept from creation");
      if (!state.renames && body.definition.name !== agent.definition.name) return error(422, "input_invalid", "The agent store keeps an agent's name from its creation; an edit does not change it.");
      agent.definition = { ...body.definition };
      agent.revisions += 1;
      return { status: 200, body: agent };
    }
    if ((match = /^\/agents\/([^/]+)$/.exec(path)) && method === "GET") {
      const agent = agents.get(decodeURIComponent(match[1]));
      return agent ? { status: 200, body: agent, etag: '"' + agent.revisions + '"' } : error(404, "not_found");
    }
    if (path === "/agents" && method === "POST") {
      const key = headers["idempotency-key"];
      const id = body.definition.id;
      if (agentKeys.has(key)) return { status: 201, body: agents.get(agentKeys.get(key)) };
      if (agents.has(id)) return error(409, "agent_exists");
      const agent = { agent_id: id, definition: { ...body.definition }, revisions: 1 };
      agents.set(id, agent);
      agentKeys.set(key, id);
      return { status: 201, body: agent };
    }
    return error(404, "not_found");
  };

  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url);
    const path = parsed.pathname.replace(/^\/v2/, "");
    const headers = Object.fromEntries(Object.entries(init.headers || {}).map(([key, value]) => [key.toLowerCase(), value]));
    const body = init.body ? JSON.parse(init.body) : undefined;
    requests.push({ method: init.method || "GET", path, body: init.body || "", headers: { ...headers, authorization: headers.authorization ? "<set>" : "" } });
    const answer = handle(init.method || "GET", path, headers, body);
    if (state.loseAnswer?.test(path) && answer.status < 300) {
      state.loseAnswer = null;
      state.down = true;
      throw new TypeError("fetch failed");
    }
    return {
      status: answer.status,
      headers: { get: (name) => (name.toLowerCase() === "etag" ? answer.etag || null : null) },
      json: async () => answer.body,
    };
  };

  // Stops a run as AgentRun's console does.
  const stop = (runId) => {
    runs.get(runId).stopped = true;
  };

  return { fetchImpl, agents, runs, requests, state, token, stop };
};

module.exports = { createFakeAgentrun };
