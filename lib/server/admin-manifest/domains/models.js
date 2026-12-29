const { kMask } = require("../../agent-admin/constants");
// Auth-profile credentials (key/token/access/refresh) are stored in full in
// auth-profiles.json and both GETs return them verbatim — mask before the
// agent transcript. Redaction is hygiene, not secrecy (threat model).
const kCredentialSecretFields = ["key", "token", "access", "refresh"];

const maskProfile = (profile) => {
  if (!profile || typeof profile !== "object") return profile;
  const masked = { ...profile };
  for (const field of kCredentialSecretFields) {
    if (masked[field]) masked[field] = kMask;
  }
  return masked;
};

const maskProfileList = (profiles) =>
  Array.isArray(profiles) ? profiles.map(maskProfile) : profiles;

module.exports = {
  domain: "models",
  title: "Models & Auth Profiles",
  summary: "Model catalog, default and fallback models, thinking levels, auth profiles",
  ops: [
    {
      id: "models.catalog",
      title: "Model catalog (available models and defaults)",
      method: "GET",
      path: "/api/models",
      tier: "safe",
    },
    {
      id: "models.catalog.refresh",
      title: "Re-read the model catalog from OpenClaw now (skips the cache and retry backoff)",
      method: "POST",
      path: "/api/models/refresh",
      tier: "write",
      readOp: "models.catalog",
      notes:
        "Returns the same shape as models.catalog. While refreshing is true the listing is the previous or bundled catalog; read models.catalog again for the fresh one.",
    },
    {
      id: "models.status",
      title: "Current default model, fallbacks, and image model",
      method: "GET",
      path: "/api/models/status",
      tier: "safe",
    },
    {
      id: "models.thinking-options",
      title: "Thinking levels available for a model",
      method: "GET",
      path: "/api/models/thinking-options",
      tier: "safe",
      params: {
        fields: [
          {
            name: "modelKey",
            location: "query",
            type: "string",
            required: true,
            description:
              "provider/model key (must contain a slash); anything else is a 400.",
          },
        ],
        example:
          "GET /api/models/thinking-options?modelKey=anthropic/claude-fable-5",
      },
    },
    {
      id: "models.check.read",
      title: "Last model check and recent model_not_found failures",
      method: "GET",
      path: "/api/models/check",
      tier: "safe",
      notes:
        "lastRun is the last full check (null until one ran); failures lists recent runs OpenClaw failed with model_not_found, newest first, with the check's reason and fix when it ran.",
    },
    {
      id: "models.check.run",
      title: "Check that each configured model's provider accepts it",
      method: "POST",
      path: "/api/models/check",
      tier: "safe",
      readOp: "models.check.read",
      params: {
        fields: [
          {
            name: "refs",
            location: "body",
            type: "array<string>",
            required: false,
            description: "provider/model refs to check (up to 50); omit to check every configured model.",
          },
          {
            name: "probe",
            location: "body",
            type: "boolean",
            required: false,
            description:
              "Default true: send one request of at most 16 output tokens per custom-provider model. false checks config and OpenClaw's listing only.",
          },
        ],
        example: '{"refs":["meta/muse-wonder-1.0"]}',
      },
      notes:
        "Never writes config. Each result has status, severity (ok, info, warn, error), reason and fix; act on fix only with the owner's consent (config edits are restart-tier).",
    },
    {
      id: "models.set",
      title: "Set the default model",
      method: "POST",
      path: "/api/models/set",
      tier: "restart",
      restart: "marks",
      idempotent: true,
      readOp: "models.status",
      params: {
        fields: [
          {
            name: "modelKey",
            location: "body",
            type: "string",
            required: true,
            description:
              "provider/model key from the catalog (must contain a slash); anything else is a 400.",
          },
        ],
        example: '{"modelKey":"anthropic/claude-fable-5"}',
      },
      notes: "Marks restart-required; the new default applies after relaunch.",
    },
    {
      id: "models.config.read",
      title: "Read model config + auth profiles (credentials masked)",
      method: "GET",
      path: "/api/models/config",
      tier: "safe",
      redactResponse: (body) => ({
        ...body,
        authProfiles: maskProfileList(body?.authProfiles),
      }),
      params: {
        fields: [
          {
            name: "agentId",
            location: "query",
            type: "string",
            required: false,
            description: "Read one agent: its own model settings over the shared defaults, and its auth store. Omit for the shared defaults and the default agent's auth store. Unknown agent: 404.",
          },
        ],
        example: "GET /api/models/config",
      },
      notes: "authProfiles include env-var-backed fallbacks; credential values are masked.",
    },
    {
      id: "models.config.update",
      title: "Save model config (primary, configured models, profiles, auth order)",
      method: "PUT",
      path: "/api/models/config",
      tier: "restart",
      restart: "marks",
      idempotent: true,
      readOp: "models.config.read",
      secretFields: [
        "profiles[].key",
        "profiles[].token",
        "profiles[].access",
        "profiles[].refresh",
      ],
      params: {
        fields: [
          {
            name: "primary",
            location: "body",
            type: "string",
            required: false,
            description:
              "New primary provider/model key (must contain a slash); omit to keep current.",
          },
          {
            name: "configuredModels",
            location: "body",
            type: "object",
            required: false,
            description:
              "Per-model settings map keyed by provider/model; non-object is a 400.",
          },
          {
            name: "profiles",
            location: "body",
            type: "array<{id, type, provider, ...credential}>",
            required: false,
            description:
              "Auth profiles to upsert (entries missing id/type/provider are skipped). Credentials are secrets — send the body via --data-stdin.",
          },
          {
            name: "authOrder",
            location: "body",
            type: "object",
            required: false,
            description: "Per-provider ordered profile-id arrays for auth fallback.",
          },
          {
            name: "agentId",
            location: "query",
            type: "string",
            required: false,
            description: "Save for one agent only: primary and configuredModels go to that agent's entry (only what differs from the shared defaults), profiles and order to its auth store. A model inherited from the defaults can't be removed for one agent. Omit to change the shared defaults. Unknown agent: 404, nothing saved.",
          },
        ],
        example:
          '{"primary":"anthropic/claude-fable-5","authOrder":{"anthropic":["anthropic:default"]}}',
      },
      hint: "Pipe secret-bearing bodies via --data-stdin so values stay out of process args.",
      notes: "Marks restart-required; api_key profiles also sync to env vars server-side.",
    },
    {
      id: "models.auth.read",
      title: "List auth profiles (credentials masked)",
      method: "GET",
      path: "/api/models/auth",
      tier: "safe",
      redactResponse: (body) => ({
        ...body,
        profiles: maskProfileList(body?.profiles),
      }),
      params: {
        fields: [
          {
            name: "agentId",
            location: "query",
            type: "string",
            required: false,
            description: "Scope to one agent's auth store; omit for the default agent.",
          },
        ],
        example: "GET /api/models/auth",
      },
    },
    {
      id: "models.auth.upsert",
      title: "Create/update an auth profile",
      method: "PUT",
      path: "/api/models/auth/:profileId",
      tier: "write",
      idempotent: true,
      readOp: "models.auth.read",
      secretFields: kCredentialSecretFields,
      params: {
        fields: [
          {
            name: "profileId",
            location: "path",
            type: "string",
            required: true,
            description: 'Profile id, conventionally "provider:label".',
          },
          {
            name: "type",
            location: "body",
            type: "string",
            required: true,
            description: "One of api_key | token | oauth; anything else is a 400.",
          },
          {
            name: "provider",
            location: "body",
            type: "string",
            required: true,
            description: "Provider id (e.g. anthropic, openai).",
          },
          {
            name: "key",
            location: "body",
            type: "string",
            required: false,
            description:
              "API key for type=api_key (token/access/refresh for the other types). Secrets — send the body via --data-stdin.",
          },
          {
            name: "agentId",
            location: "query",
            type: "string",
            required: false,
            description: "Scope to one agent's auth store; omit for the default agent.",
          },
        ],
        example: '{"type":"api_key","provider":"anthropic","key":"sk-ant-..."}',
      },
      hint: "Pipe secret-bearing bodies via --data-stdin so values stay out of process args.",
      notes: "api_key profiles also sync their provider env var server-side.",
    },
    {
      id: "models.auth.remove",
      title: "Delete an auth profile",
      method: "DELETE",
      path: "/api/models/auth/:profileId",
      tier: "write",
      idempotent: true,
      readOp: "models.auth.read",
      params: {
        fields: [
          {
            name: "profileId",
            location: "path",
            type: "string",
            required: true,
            description:
              "Profile id to remove; unknown ids return ok with removed:false.",
          },
          {
            name: "agentId",
            location: "query",
            type: "string",
            required: false,
            description: "Scope to one agent's auth store; omit for the default agent.",
          },
        ],
        example: "DELETE /api/models/auth/anthropic:default",
      },
    },
  ],
};
