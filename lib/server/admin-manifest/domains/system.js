const { kMask } = require("../../agent-admin/constants");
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
      title: "Restart the OpenClaw gateway",
      method: "POST",
      path: "/api/gateway/restart",
      tier: "dangerous",
      restart: "restarts",
      idempotent: false,
      readOp: "system.restart-status",
      hint: "Restart drops the agent's own session mid-flight; confirm with the user first.",
      notes:
        "An active restart attaches to its operationId; other busy operations refuse without queueing. 409 codes include operation_in_progress, booting and lease_expired; read code/hint. With ?async=1 admission returns 202 + operationId, not completed recovery.",
    },
    {
      id: "system.gateway-restart-expedite",
      title: "Cut a routine restart's drain short (human-only)",
      method: "POST",
      path: "/api/gateway/restart/expedite",
      tier: "denied",
      hint: "Only an operator may interrupt the agent's active work; a routine restart waits for it.",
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
