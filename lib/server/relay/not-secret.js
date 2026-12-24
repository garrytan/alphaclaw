const { redactSecretText } = require("../utils/redact");
const { timingSafeStringEqual } = require("../utils/timing-safe");

// Settings whose value is never a secret, so the relay masker (mask.js) leaves
// them out of what it masks and looks for. Every other setting is masked,
// whatever its value looks like, and so is a listed value that any other
// setting holds too. A listed setting is left out only while its value is of
// the kind it is for: a key pasted into the wrong line is still masked.

// GOG_KEYRING_PASSWORD left at its published default (bin/alphaclaw.js sets
// it to the product's name) is not a secret: it is in AlphaClaw's own source,
// and masking it turned every reply that mentioned the product into "***".
const kGogKeyringDefaultPassword = "alphaclaw";

const isNumber = (value) => /^\d{1,12}$/.test(value);
// At most three words of at most 15 characters, each with a short number at
// most ("robin-agents", "gbrain-base-v2"), and nothing with a credential's
// shape. The keys, tokens, ids and app passwords (16 letters) services issue
// do not fit. A short password someone made up does, so only settings that
// never hold a password belong on the list.
const kPlainNamePattern = /^[A-Za-z][a-z]*(?:[A-Z][a-z]+)*\d{0,3}(?:[-_.][A-Za-z][a-z]*(?:[A-Z][a-z]+)*\d{0,3}){0,2}$/;
const isPlainName = (value) =>
  value.length <= 39 && kPlainNamePattern.test(value) && value.split(/[-_.]/).every((word) => word.length <= 15) && redactSecretText(value) === value;

const kNeverSecretSettings = new Map([
  ["GOG_KEYRING_PASSWORD", (value) => timingSafeStringEqual(value, kGogKeyringDefaultPassword)],
  ["BACKBLAZE_KEY_NAME", isPlainName],
  ["CRON_AGENT_SETUP_WATCHDOG_MS", isNumber],
  ["GBRAIN_DRIFT_TIMEOUT_MS", isNumber],
  ["GBRAIN_SCHEMA_PACK", isPlainName],
  ["GITHUB_AGENTS_USER", isPlainName],
]);

const isNeverSecretSetting = (key, value) => Boolean(kNeverSecretSettings.get(key)?.(String(value ?? "").trim()));

// models.providers.<id>.auth in openclaw.json names how the provider signs in.
// OpenClaw takes only these words for it.
const kProviderAuthModes = new Set(["api-key", "aws-sdk", "oauth", "token", "none", "native-command"]);
const withoutProviderAuthModes = (config) => {
  const providers = config?.models?.providers;
  if (!providers || typeof providers !== "object" || Array.isArray(providers)) return config;
  const cleaned = Object.entries(providers).map(([id, provider]) => {
    if (!provider || typeof provider !== "object" || !kProviderAuthModes.has(provider.auth)) return [id, provider];
    const { auth, ...rest } = provider;
    return [id, rest];
  });
  return { ...config, models: { ...config.models, providers: Object.fromEntries(cleaned) } };
};

module.exports = { isNeverSecretSetting, kNeverSecretSettings, kProviderAuthModes, withoutProviderAuthModes };
