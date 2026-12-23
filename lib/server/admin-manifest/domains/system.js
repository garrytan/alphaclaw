const { kMask } = require("../../agent-admin/constants");
const { parseDeferredRestartEnv } = require("../../constants");

const gatewayRestartTierResolver = (req) => {
  const body = req?.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
  if (body.force === true) return "denied";
  if (typeof body.when === "string" && body.when.trim().toLowerCase() === "now") return "denied";
  if (body.quietMinutes !== undefined && body.quietMinutes !== null && typeof body.quietMinutes !== "boolean") {
    const q = Number(body.quietMinutes);
    const floor = parseDeferredRestartEnv().quietMinutes;
    if (Number.isFinite(q) && q < floor) return "denied";
  }
  return "dangerous";
};

const gatewayRestartDenyResponse = () => {
  const floor = parseDeferredRestartEnv().quietMinutes;
  return {
    type: "urn:alphaclaw:error:restart:human_required",
    title: "Human admin required",
    status: 403,
    detail: "Agent callers cannot request immediate restarts, force overrides, or quiet windows shorter than the configured floor.",
    ok: false,
    code: "human_required",
    error: "Agent callers cannot request immediate restarts, force overrides, or quiet windows shorter than the configured floor.",
    hint: `Omit when (or pass when="idle") without force and with quietMinutes >= ${floor}, or ask a human admin to run the override in the Setup UI.`,
    recovery: "ask_human_admin",
    sideEffects: "none",
  };
};

const gatewayRestartConfirmSummary = (req) => {
  const body = req?.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
  const floor = parseDeferredRestartEnv().quietMinutes;
  const parsed = body.quietMinutes !== undefined && body.quietMinutes !== null ? Number(body.quietMinutes) : NaN;
  const mins = Number.isFinite(parsed) && parsed >= floor ? parsed : floor;
  return `Queue a gateway restart when idle (quiet window: ${mins}m)`;
};
// The dashboard URL embeds the gateway token in its #token= fragment — a
// live credential. The agent gets the tokenless path plus a presence marker.
// Stop evidence is operator material (admin sessions only, see
// routes/system.js stripOperatorEvidence); the agent reads the outcome.
const redactRestartEvidence = (body) => {
  if (!body || typeof body !== "object" || !body.lastOperation || typeof body.lastOperation !== "object") return body;
  const { stopEvidence, timeline, timelineOmitted, ...rest } = body.lastOperation;
  return { ...body, lastOperation: rest };
};

const redactDashboardUrl = (body) => {
  if (!body || typeof body !== "object" || typeof body.url !== "string") {
    return body;
  }
  if (!/[#?&]token=/.test(body.url)) return body;
  return { ...body, url: "/openclaw", dashboardToken: kMask };
};

// The agent actor's whole view of a session row (d5, ALPH-68): the fields
// this route served before the chat rework. Labels, kinds and activity are
// for signed-in people (labels carry Telegram names and titles).
const kAgentSessionFields = [
  "key",
  "sessionId",
  "updatedAt",
  "agentId",
  "agentLabel",
  "channel",
  "groupName",
  "topicName",
  "replyChannel",
  "replyTo",
  "replyAccountId",
  "deliverable",
];
const redactAgentSessions = (body) => {
  if (!body || typeof body !== "object" || !Array.isArray(body.sessions)) return body;
  return {
    ...body,
    sessions: body.sessions.map((row) =>
      Object.fromEntries(kAgentSessionFields.filter((field) => field in (row || {})).map((field) => [field, row[field]])),
    ),
  };
};

module.exports = {
  domain: "system",
  title: "System & Gateway",
  summary: "AlphaClaw status and SSE stream, feature flags, git-sync cron, AlphaClaw self-update, gateway restart, dashboard link",
  ops: [
    {
      id: "system.status",
      title: "AlphaClaw status (gateway, channels, versions, config snapshot)",
      method: "GET",
      path: "/api/status",
      tier: "safe",
    },
    {
      id: "system.status-events",
      title: "Live status event stream (SSE, status + watchdog + doctor)",
      method: "GET",
      path: "/api/events/status",
      tier: "safe",
      streaming: true,
      notes: "Server-sent events every 2s; close the connection when done.",
    },
    {
      id: "system.sync-cron.read",
      title: "Read hourly git-sync cron status",
      method: "GET",
      path: "/api/sync-cron",
      tier: "safe",
    },
    {
      id: "system.sync-cron.update",
      title: "Enable/disable or reschedule the hourly git-sync cron",
      method: "PUT",
      path: "/api/sync-cron",
      tier: "write",
      idempotent: true,
      readOp: "system.sync-cron.read",
      params: {
        fields: [
          {
            name: "enabled",
            location: "body",
            type: "boolean",
            required: false,
            description:
              "Install (true) or remove (false) the system cron entry. Omitted keeps the current value. Non-boolean is rejected (400).",
          },
          {
            name: "schedule",
            location: "body",
            type: "string",
            required: false,
            description:
              "Five space-separated NUMERIC cron fields within real ranges (minute 0-59, hour 0-23, dom 1-31, month 1-12, dow 0-7; */n steps and a-b ranges allowed). Named days/months and @aliases are rejected (400). Omitted keeps the current schedule.",
          },
        ],
        example: '{"enabled":true,"schedule":"0 * * * *"}',
      },
    },
    {
      id: "system.config",
      title: "Read AlphaClaw config (feature flags)",
      method: "GET",
      path: "/api/alphaclaw/config",
      tier: "safe",
    },
    {
      id: "system.features.openai-compat-api",
      title: "Enable/disable the OpenAI-compatible API feature",
      method: "PUT",
      path: "/api/alphaclaw/config/features/openai-compat-api",
      tier: "restart",
      restart: "marks",
      idempotent: true,
      readOp: "system.config",
      params: {
        fields: [
          {
            name: "enabled",
            location: "body",
            type: "boolean",
            required: true,
            description:
              "Feature flag value; non-boolean is rejected (400). Enabling may rewrite gateway proxy config and mark restart-required.",
          },
        ],
        example: '{"enabled":true}',
      },
    },
    // Route ships with the agent-admin dashboard toggle; authored ahead so the
    // deny is explicit the moment it lands.
    {
      id: "system.features.agent-admin",
      title: "Toggle the agent-admin feature flag (operator-only)",
      method: "PUT",
      path: "/api/alphaclaw/config/features/agent-admin",
      tier: "denied",
      hint: "The agent may not govern its own agent-admin flag; an operator toggles it in the dashboard.",
    },
    {
      id: "system.version",
      title: "AlphaClaw version status (installed vs latest)",
      method: "GET",
      path: "/api/alphaclaw/version",
      tier: "safe",
      params: {
        fields: [
          {
            name: "refresh",
            location: "query",
            type: "string",
            required: false,
            description: "Pass 1 to bypass the cache and re-check the latest release.",
          },
        ],
        example: "GET /api/alphaclaw/version?refresh=1",
      },
    },
    {
      id: "system.release-notes",
      title: "AlphaClaw release notes from GitHub",
      method: "GET",
      path: "/api/alphaclaw/release-notes",
      tier: "safe",
      params: {
        fields: [
          {
            name: "tag",
            location: "query",
            type: "string",
            required: false,
            description:
              "Release tag to fetch; omitted fetches the latest release. Malformed tags are rejected (400).",
          },
        ],
        example: "GET /api/alphaclaw/release-notes?tag=v0.9.35",
      },
    },
    {
      id: "system.update",
      title: "Update AlphaClaw to the latest release",
      method: "POST",
      path: "/api/alphaclaw/update",
      tier: "dangerous",
      restart: "restarts",
      idempotent: false,
      readOp: "system.version",
      hint: "Update restarts the AlphaClaw server — the agent's own session drops.",
      notes: "409 while an OpenClaw version change is in progress; retry after it finishes.",
    },
    {
      id: "system.update.resolve",
      title: "Resolve a managed deployment attempt after checking the provider",
      method: "POST",
      path: "/api/alphaclaw/update/:attemptId/resolve",
      tier: "denied",
      hint: "Only a human admin may attest that the deployment provider has finished or cancelled the attempt.",
    },
    {
      id: "system.gateway-dashboard",
      title: "Gateway dashboard link (token redacted)",
      method: "GET",
      path: "/api/gateway/dashboard",
      tier: "safe",
      redactResponse: redactDashboardUrl,
      notes:
        "The agent gets the tokenless URL; operators launch tokened links through the /gateway/launch redirect.",
    },
    {
      id: "system.gateway-activity",
      title: "Active gateway runs summary (counts, oldest age, kind and channel breakdown)",
      method: "GET",
      path: "/api/gateway/activity",
      tier: "safe",
      notes:
        "Read-only pre-restart visibility into active turns (including global and unknown session scopes, coalesced single-flight per live probe). Exposes aggregate counts, runCountExact, oldest active session age, and coarse kind/channel buckets only (no session keys, titles, message content, or PII). Whenever the gateway or sessions.list RPC is unreachable, available is false and counts are null.",
    },
    {
      id: "system.restart-status",
      title: "Restart-required and restart-in-progress state",
      method: "GET",
      path: "/api/restart-status",
      tier: "safe",
      redactResponse: redactRestartEvidence,
      notes:
        "lastOperation.stopEvidence (pids, process descriptions, the restart CLI's refusal line) is stripped for the agent actor; the outcome, code and hint stay. schedule: the operator's scheduled restart, or null.",
    },
    {
      id: "system.restart-status.dismiss",
      title: "Dismiss the restart-required flag without restarting",
      method: "POST",
      path: "/api/restart-status/dismiss",
      tier: "write",
      idempotent: true,
      readOp: "system.restart-status",
      notes: "Clears the flag only; pending config changes still need a restart to apply.",
    },
    {
      id: "system.gateway-restart",
      title: "Queue a gateway restart when idle",
      method: "POST",
      path: "/api/gateway/restart",
      tier: "dangerous",
      tierResolver: gatewayRestartTierResolver,
      denyResponse: gatewayRestartDenyResponse,
      confirmSummary: gatewayRestartConfirmSummary,
      restart: "restarts",
      idempotent: true,
      readOp: "system.restart-status",
      hint: 'Defaults to when: "idle" (returns 202 queued and restarts after active work drains and the quiet window elapses). Agents cannot pass force: true, when: "now", or quietMinutes below the configured floor.',
      notes:
        "Pass Idempotency-Key (or body.idempotencyKey) to make retries safe. On transport uncertainty after sending, reconcile read-only via GET /api/gateway/restart/requests (with Idempotency-Key or X-AlphaClaw-Confirm-Id header) or GET /api/gateway/restart/requests/:queueId instead of re-POSTing.",
      params: {
        fields: [
          {
            name: "when",
            location: "body",
            type: "string",
            required: false,
            description: 'Defaults to "idle" (queued until quiet). "now" is human-admin-only (403 human_required for agents).',
          },
          {
            name: "quietMinutes",
            location: "body",
            type: "number",
            required: false,
            description: "Optional idle cool-off window in minutes (0..120). Agents cannot pass a value below the configured floor.",
          },
          {
            name: "idempotencyKey",
            location: "body",
            type: "string",
            required: false,
            description: "Optional caller-chosen key (1-128 chars, /^[A-Za-z0-9._:-]{1,128}$/); Idempotency-Key header is also accepted.",
          },
          {
            name: "reason",
            location: "body",
            type: "string",
            required: false,
            description: "Optional concise reason recorded in restart attribution.",
          },
          {
            name: "source",
            location: "body",
            type: "string",
            required: false,
            description: "Optional short source tag (/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/).",
          },
        ],
        example: '{"when":"idle","reason":"apply config"}',
      },
    },
    {
      id: "system.gateway-restart-request.lookup",
      title: "Look up a gateway restart request by Idempotency-Key or confirmId header",
      method: "GET",
      path: "/api/gateway/restart/requests",
      tier: "safe",
      notes:
        "Read-only reconciliation for a lost POST /api/gateway/restart response. Send Idempotency-Key or X-AlphaClaw-Confirm-Id in request headers (never in URL).",
    },
    {
      id: "system.gateway-restart-request",
      title: "Read status of a queued or completed gateway restart request",
      method: "GET",
      path: "/api/gateway/restart/requests/:queueId",
      tier: "safe",
      notes:
        "Owner-scoped read-only status for a queued, running, or recently completed restart request.",
      params: {
        fields: [
          {
            name: "queueId",
            location: "path",
            type: "string",
            required: true,
            description: "Opaque queueId returned by POST /api/gateway/restart.",
          },
        ],
        example: "GET /api/gateway/restart/requests/rq_0123456789abcdef0123",
      },
    },
    {
      id: "system.gateway-restart-expedite",
      title: "Stop waiting for a clean stop in a routine restart (human-only)",
      method: "POST",
      path: "/api/gateway/restart/expedite",
      tier: "denied",
      hint: "Only an operator may end the wait early; a routine restart gives OpenClaw time to stop by itself.",
    },
    {
      id: "system.gateway-restart-schedule",
      title: "Schedule a later gateway restart (human-only)",
      method: "POST",
      path: "/api/gateway/restart/schedule",
      tier: "denied",
      hint: "Only an operator may schedule a restart.",
    },
    {
      id: "system.gateway-restart-schedule.cancel",
      title: "Cancel the scheduled restart (human-only)",
      method: "DELETE",
      path: "/api/gateway/restart/schedule",
      tier: "denied",
      hint: "Only an operator may cancel it.",
    },
    // Self-loop surfaces: the agent messaging itself (or replaying its own
    // transcripts) creates feedback loops and impersonation risk.
    {
      id: "system.agent-sessions",
      title: "List agent sessions (labels, channels, reply targets)",
      method: "GET",
      path: "/api/agent/sessions",
      tier: "safe",
      redactResponse: redactAgentSessions,
      notes: "The agent actor sees routing fields only; session labels, kinds and activity are for signed-in people.",
    },
    {
      id: "system.agent-message",
      title: "Send a message into an agent session (human-only)",
      method: "POST",
      path: "/api/agent/message",
      tier: "denied",
      hint: "Self-loop: talk to the user directly instead of messaging agent sessions.",
    },
    {
      id: "system.chat-history",
      title: "Read a session's chat transcript (human-only)",
      method: "GET",
      path: "/api/chat/history",
      tier: "denied",
      hint: "Self-loop: talk to the user directly instead of reading session transcripts.",
    },
  ],
};
