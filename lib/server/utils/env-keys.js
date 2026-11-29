const { kSystemVars, kKnownVars } = require("../constants");
// Acyclic: env.js and its dependencies do not require this module.
const { normalizeEnvKey } = require("../env");
const { kDeploymentOnlyEnvKeys } = require("../deployment-only-env");

// Env keys the /api/env editor and the agent-admin tier resolver must agree on.
// Single source of truth so the manifest tierResolver (env.js) classifies keys
// exactly as PUT /api/env treats them (system.js), preventing a mismatch where
// the resolver escalates on a key the route preserves/rejects server-side.

// Channel tokens are managed by the channel flows, not the raw env editor.
const kManagedChannelTokenPattern =
  /^(?:TELEGRAM_BOT_TOKEN|DISCORD_BOT_TOKEN|SLACK_BOT_TOKEN|SLACK_APP_TOKEN|WHATSAPP_OWNER_NUMBER)(?:_[A-Z0-9_]+)?$/;

// System vars plus keys reserved for other input surfaces — never editable via
// the generic env editor.
const kEnvVarsReservedForUserInput = new Set([
  "GITHUB_WORKSPACE_REPO",
  "GOG_KEYRING_PASSWORD",
  "ALPHACLAW_ROOT_DIR",
  "OPENCLAW_HOME",
  "OPENCLAW_CONFIG_PATH",
  // Managed alongside its four siblings above (issue #25): a user-set value
  // in .env would fight the state-dir resolution alphaclaw exports for every
  // process — and a wrong one silently builds a second state database.
  "OPENCLAW_STATE_DIR",
  "XDG_CONFIG_HOME",
]);

const kReservedUserEnvVarKeys = Array.from(
  new Set([...kSystemVars, ...kEnvVarsReservedForUserInput, ...kDeploymentOnlyEnvKeys]),
);
const kReservedUserEnvVarKeySet = new Set(kReservedUserEnvVarKeys);

// Keys the HUMAN Envars editor owns, but that the agent actor must not
// silently write: they reconfigure the Claude Code sidebar launcher, so an
// agent PUT /api/env that sets/rotates/clears one repoints the operator's
// one-click launcher at an agent-chosen routine + token — the operator's next
// click would then fire it. These stay human-editable (visibleInEnvars) but an
// agent change to them escalates env.update to a dangerous-tier operator
// confirm (see env.js tierResolver). Distinct from hidden vars (which are
// preserved server-side for everyone) because humans DO edit these.
const kAgentProtectedEnvKeys = new Set([
  "CLAUDE_CODE_ROUTINE_URL",
  "CLAUDE_CODE_ROUTINE_TOKEN",
  // The local rescue-session keys reconfigure the same one-click launcher —
  // CLAUDE_CODE_LOCAL_CWD is the sharpest (the target dir's .claude/ hooks
  // load into sessions and spawn pre-seeds trust for it), and AUTOSTART /
  // SPAWN_ON_INCIDENT cause autonomous spawns with no operator click at all.
  "CLAUDE_CODE_LOCAL_ENABLED",
  "CLAUDE_CODE_LOCAL_AUTOSTART",
  "CLAUDE_CODE_LOCAL_PERMISSION_MODE",
  "CLAUDE_CODE_LOCAL_CWD",
  "CLAUDE_CODE_LOCAL_SPAWN_ON_INCIDENT",
  // The Slack app the Connect Slack page sends an admin to: an agent change
  // would point the admin's next Connect at an agent-chosen app.
  "SLACK_OAUTH_CLIENT_ID",
  "SLACK_OAUTH_CLIENT_SECRET",
  // The plugins the gateway must load before it serves (required-plugins.js);
  // deployment env only as well.
  "ALPHACLAW_REQUIRED_PLUGINS",
]);

// Normalize before the Set check: the write path persists the canonicalized
// key, so a raw padded/linebroken key must resolve to the same protected
// identity the resolver would escalate on (closes the tier-bypass).
const isAgentProtectedEnvKey = (key) =>
  kAgentProtectedEnvKeys.has(normalizeEnvKey(key));

const isManagedChannelTokenKey = (key) =>
  kManagedChannelTokenPattern.test(String(key || "").trim().toUpperCase());

const isReservedUserEnvVar = (key) =>
  kReservedUserEnvVarKeySet.has(normalizeEnvKey(key));

const isVisibleInEnvars = (def) => def?.visibleInEnvars !== false;

// Known vars that are deliberately hidden from the editor (e.g. ANTHROPIC_TOKEN)
// — the route preserves them on write, so the tier resolver must not treat
// clearing one as an agent action.
const kHiddenKnownVarKeys = new Set(
  kKnownVars.filter((def) => !isVisibleInEnvars(def)).map((def) => def.key),
);

// True when the agent's env editor can actually add/change/delete this key.
// A cleared reserved/managed/hidden key is preserved server-side regardless of
// the payload, so it must not drive tier escalation.
const isAgentEditableEnvKey = (key) =>
  !isReservedUserEnvVar(key) &&
  !isManagedChannelTokenKey(key) &&
  !kHiddenKnownVarKeys.has(key);

// Names the secret drop (secret-drop/) may store, in AlphaClaw's .env and
// OpenClaw's secret store alike: OpenClaw's own store grammar, and none of the
// keys another surface owns or the agent must not set. Checked when the link
// is requested and again on Save.
const kSecretDropNamePattern = /^[A-Z][A-Z0-9_]{0,127}$/;

const classifySecretDropKey = (name) => {
  if (typeof name !== "string" || !kSecretDropNamePattern.test(name)) {
    return { ok: false, reason: "invalid_name", error: "Use an uppercase name: A-Z, 0-9 and _, starting with a letter." };
  }
  if (kDeploymentOnlyEnvKeys.includes(name)) {
    return { ok: false, reason: "deployment_only", error: `${name} is set in the deployment environment only.` };
  }
  if (kReservedUserEnvVarKeySet.has(name)) {
    return { ok: false, reason: "reserved", error: `${name} is reserved for AlphaClaw.` };
  }
  if (isManagedChannelTokenKey(name)) {
    return { ok: false, reason: "managed_channel_token", error: `${name} is managed from Channels.` };
  }
  if (kAgentProtectedEnvKeys.has(name)) {
    return { ok: false, reason: "agent_protected", error: `${name} configures the Claude Code launcher; set it in Envars.` };
  }
  if (kHiddenKnownVarKeys.has(name)) {
    return { ok: false, reason: "managed_by_alphaclaw", error: `${name} is managed by AlphaClaw.` };
  }
  return { ok: true };
};

module.exports = {
  classifySecretDropKey,
  kManagedChannelTokenPattern,
  kEnvVarsReservedForUserInput,
  kReservedUserEnvVarKeys,
  kHiddenKnownVarKeys,
  kAgentProtectedEnvKeys,
  isManagedChannelTokenKey,
  isReservedUserEnvVar,
  isVisibleInEnvars,
  isAgentEditableEnvKey,
  isAgentProtectedEnvKey,
};
