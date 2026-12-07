const path = require("path");
const { isBobochangKidAgentId } = require("../../../plugin/relay-guard/policy");
const { kBobochangKidWorkspaceFolder } = require("../../bobochang/constants");

const extractAgentIdFromReq = (req) => {
  const rawPath = `${String(req?.baseUrl || "")}${String(req?.path || "")}`.split("?")[0];
  const match = rawPath.match(/^\/api\/agents\/([^/]+)(?:\/|$)/);
  if (match && match[1]) {
    try {
      return decodeURIComponent(match[1]);
    } catch {
      return match[1];
    }
  }
  return req?.params?.id;
};

const targetsBobochangWorkspaceFolder = (folder) => {
  const raw = String(folder || "").trim();
  if (!raw) return false;
  const normalized = path.posix
    .normalize(raw.replace(/\\/g, "/"))
    .replace(/^\/+|\/+$/g, "");
  const segments = normalized.split("/").filter(Boolean);
  return segments.some((seg) => seg.toLowerCase() === kBobochangKidWorkspaceFolder);
};

const denyBobochangKidTarget = (baseTier, readId) => (req) =>
  isBobochangKidAgentId(readId(req)) ? "denied" : baseTier;

const bobochangKidCreateTier = (req) =>
  isBobochangKidAgentId(req?.body?.id) ||
  targetsBobochangWorkspaceFolder(req?.body?.workspaceFolder)
    ? "denied"
    : "write";
const bobochangKidPathTier = denyBobochangKidTarget("write", extractAgentIdFromReq);
const bobochangKidDeleteTier = denyBobochangKidTarget("dangerous", extractAgentIdFromReq);

module.exports = {
  domain: "agents",
  title: "Agents",
  summary: "Agents: list, create, update, delete, default agent, channel bindings, workspace size",
  ops: [
    {
      id: "agents.list",
      title: "List agents and agent defaults",
      method: "GET",
      path: "/api/agents",
      tier: "safe",
    },
    {
      id: "agents.detail",
      title: "Read one agent",
      method: "GET",
      path: "/api/agents/:id",
      tier: "safe",
      params: {
        fields: [
          {
            name: "id",
            location: "path",
            type: "string",
            required: true,
            description: "Agent id; unknown ids return 404.",
          },
        ],
        example: "GET /api/agents/main",
      },
    },
    {
      id: "agents.workspace-size",
      title: "Read an agent's workspace path and size on disk",
      method: "GET",
      path: "/api/agents/:id/workspace-size",
      tier: "safe",
      params: {
        fields: [
          {
            name: "id",
            location: "path",
            type: "string",
            required: true,
            description: "Agent id; unknown ids return 404.",
          },
        ],
        example: "GET /api/agents/main/workspace-size",
      },
    },
    {
      id: "agents.bindings-list",
      title: "List channel bindings for an agent",
      method: "GET",
      path: "/api/agents/:id/bindings",
      tier: "safe",
      params: {
        fields: [
          {
            name: "id",
            location: "path",
            type: "string",
            required: true,
            description: "Agent id; unknown ids return 404.",
          },
        ],
        example: "GET /api/agents/main/bindings",
      },
    },
    {
      id: "agents.create",
      title: "Create an agent (scaffolds its workspace)",
      method: "POST",
      path: "/api/agents",
      tier: "write",
      tierResolver: bobochangKidCreateTier,
      idempotent: false,
      readOp: "agents.list",
      params: {
        fields: [
          {
            name: "id",
            location: "body",
            type: "string",
            required: true,
            description:
              "Lowercase letters, numbers, hyphens only; rejected otherwise. Existing ids return 409.",
          },
          {
            name: "name",
            location: "body",
            type: "string",
            required: false,
            description: "Display name; defaults to a name derived from the id.",
          },
          {
            name: "workspaceFolder",
            location: "body",
            type: "string",
            required: false,
            description: "Workspace folder to scaffold; defaults to a per-agent folder.",
          },
          {
            name: "model",
            location: "body",
            type: "string",
            required: false,
            description: "Per-agent model override; omit to inherit the global default.",
          },
          {
            name: "identity",
            location: "body",
            type: "object",
            required: false,
            description: "Identity fields (persona etc.); `name` here loses to top-level name.",
          },
        ],
        example: '{"id":"support-bot","name":"Support Bot"}',
      },
    },
    {
      id: "agents.update",
      title: "Update an agent (name, identity, model, tools, thinking default)",
      method: "PUT",
      path: "/api/agents/:id",
      tier: "write",
      tierResolver: bobochangKidPathTier,
      idempotent: true,
      readOp: "agents.detail",
      params: {
        fields: [
          {
            name: "id",
            location: "path",
            type: "string",
            required: true,
            description: "Agent id; unknown ids return 404.",
          },
          {
            name: "name",
            location: "body",
            type: "string",
            required: false,
            description: "New display name.",
          },
          {
            name: "identity",
            location: "body",
            type: "object",
            required: false,
            description: "REPLACES the whole identity object when provided — send every field you want kept.",
          },
          {
            name: "model",
            location: "body",
            type: "string|null",
            required: false,
            description: "Per-agent model override; null clears it (inherit global default).",
          },
          {
            name: "tools",
            location: "body",
            type: "object|null",
            required: false,
            description: "{profile, alsoAllow[], deny[]}; null or non-object clears the tools config.",
          },
          {
            name: "thinkingDefault",
            location: "body",
            type: "string|null",
            required: false,
            description: "Default thinking level; invalid values are rejected (400), null clears it.",
          },
        ],
        example: '{"name":"Support Bot","model":null}',
      },
      notes: "Omitted fields are left untouched, but `identity` is replace-not-merge.",
    },
    {
      id: "agents.binding-add",
      title: "Bind a channel/peer to an agent",
      method: "POST",
      path: "/api/agents/:id/bindings",
      tier: "write",
      tierResolver: bobochangKidPathTier,
      idempotent: false,
      readOp: "agents.bindings-list",
      params: {
        fields: [
          {
            name: "id",
            location: "path",
            type: "string",
            required: true,
            description: "Agent id; unknown ids return 404.",
          },
          {
            name: "channel",
            location: "body",
            type: "string",
            required: true,
            description: "Channel provider to match (e.g. telegram). Required; empty is rejected.",
          },
          {
            name: "accountId",
            location: "body",
            type: "string",
            required: false,
            description: 'Channel account to match; omitted means "default".',
          },
          {
            name: "guildId",
            location: "body",
            type: "string",
            required: false,
            description: "Discord guild to match.",
          },
          {
            name: "teamId",
            location: "body",
            type: "string",
            required: false,
            description: "Slack team to match.",
          },
          {
            name: "peer",
            location: "body",
            type: "object",
            required: false,
            description: "Peer match (chat/user scope); narrows the binding to one conversation.",
          },
          {
            name: "parentPeer",
            location: "body",
            type: "object",
            required: false,
            description: "Parent-peer match (e.g. forum parent) for thread-scoped bindings.",
          },
          {
            name: "roles",
            location: "body",
            type: "array<string>",
            required: false,
            description: "Role names to match.",
          },
        ],
        example: '{"channel":"telegram","accountId":"default"}',
      },
      notes: "A binding already assigned to another agent returns 409.",
    },
    {
      id: "agents.binding-remove",
      title: "Remove a channel binding from an agent",
      method: "DELETE",
      path: "/api/agents/:id/bindings",
      tier: "write",
      tierResolver: bobochangKidPathTier,
      idempotent: false,
      readOp: "agents.bindings-list",
      params: {
        fields: [
          {
            name: "id",
            location: "path",
            type: "string",
            required: true,
            description: "Agent id.",
          },
          {
            name: "channel",
            location: "body",
            type: "string",
            required: true,
            description: "Channel of the binding to remove; the body must match an existing binding exactly (else 404).",
          },
          {
            name: "accountId",
            location: "body",
            type: "string",
            required: false,
            description: "Account of the binding to remove; omitted matches \"default\".",
          },
          {
            name: "guildId",
            location: "body",
            type: "string",
            required: false,
            description: "Guild of the binding to remove, if the binding has one.",
          },
          {
            name: "teamId",
            location: "body",
            type: "string",
            required: false,
            description: "Team of the binding to remove, if the binding has one.",
          },
          {
            name: "peer",
            location: "body",
            type: "object",
            required: false,
            description: "Peer match of the binding to remove, if the binding has one.",
          },
          {
            name: "parentPeer",
            location: "body",
            type: "object",
            required: false,
            description: "Parent-peer match of the binding to remove, if the binding has one.",
          },
          {
            name: "roles",
            location: "body",
            type: "array<string>",
            required: false,
            description: "Roles of the binding to remove, if the binding has them.",
          },
        ],
        example: '{"channel":"telegram","accountId":"default"}',
      },
    },
    {
      id: "agents.delete",
      title: "Delete an agent",
      method: "DELETE",
      path: "/api/agents/:id",
      tier: "dangerous",
      tierResolver: bobochangKidDeleteTier,
      idempotent: false,
      readOp: "agents.list",
      params: {
        fields: [
          {
            name: "id",
            location: "path",
            type: "string",
            required: true,
            description: "Agent to delete. The default/main agent cannot be deleted (400).",
          },
          {
            name: "snapshot",
            location: "query",
            type: "boolean",
            required: false,
            description:
              "Defaults to true: OpenClaw first writes a verified snapshot of the agent's chat history and AlphaClaw copies its workspace into an archive on this box; if that fails nothing is deleted. \"0|false|no|off\" deletes without one (chat history is erased). keepWorkspace is still accepted as an alias.",
          },
        ],
        example: "DELETE /api/agents/support-bot?snapshot=true",
      },
      hint:
        "OpenClaw's own agents.delete on the serving gateway removes the agent with its bindings, cron jobs and exec approvals and moves its files to OpenClaw's Trash; no restart. 409 while the gateway isn't running. The answer carries outcome: deleted, cleanup_incomplete (call agents.finish-delete), not_deleted (502), unknown (202; read agents.deletions), config_only. Read agents.delete-preview first.",
    },
    {
      id: "agents.delete-preview",
      title: "Preview what deleting an agent removes and whether a snapshot fits",
      method: "GET",
      path: "/api/agents/:id/delete-preview",
      tier: "safe",
      params: {
        fields: [
          {
            name: "id",
            location: "path",
            type: "string",
            required: true,
            description: "Agent id. An unconfigured id with an unfinished deletion answers state: cleanup_incomplete.",
          },
        ],
        example: "GET /api/agents/support-bot/delete-preview",
      },
      redactResponse: (body) => {
        if (!body?.preview?.workspace) return body;
        const { path: _path, ...workspace } = body.preview.workspace;
        return { ...body, preview: { ...body.preview, workspace } };
      },
      hint: "The workspace path is stripped for the agent actor.",
    },
    {
      id: "agents.finish-delete",
      title: "Finish an agent deletion OpenClaw couldn't complete",
      method: "POST",
      path: "/api/agents/:id/finish-delete",
      tier: "dangerous",
      idempotent: false,
      readOp: "agents.deletions",
      params: {
        fields: [
          {
            name: "id",
            location: "path",
            type: "string",
            required: true,
            description: "An agent whose deletion is listed as cleanup_incomplete.",
          },
        ],
        example: "POST /api/agents/support-bot/finish-delete",
      },
      hint: "Sends OpenClaw's agents.delete again for a journaled, unfinished deletion. No new snapshot.",
    },
    {
      id: "agents.deletions",
      title: "Recent agent deletions and their outcomes",
      method: "GET",
      path: "/api/agent-deletions",
      tier: "safe",
      redactResponse: (body) => ({
        ...body,
        deletions: (body?.deletions || []).map(({ archive: _archive, ...entry }) => entry),
      }),
      hint: "Latest outcome per agent plus OpenClaw's unfinished deletions. Snapshot names are stripped for the agent actor.",
    },
    {
      id: "agents.set-default",
      title: "Set the default agent",
      method: "POST",
      path: "/api/agents/:id/default",
      tier: "write",
      tierResolver: bobochangKidPathTier,
      idempotent: true,
      readOp: "agents.list",
      params: {
        fields: [
          {
            name: "id",
            location: "path",
            type: "string",
            required: true,
            description: "Agent to promote; unknown ids return 404. Clears the flag on every other agent.",
          },
        ],
        example: "POST /api/agents/support-bot/default",
      },
    },
  ],
};
