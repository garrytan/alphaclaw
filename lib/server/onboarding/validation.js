const { getEnvVarForApiKeyProvider } = require("../auth-profiles");

const kAnthropicSetupTokenPrefix = "sk-ant-oat01-";
const kAnthropicApiKeyPrefix = "sk-ant-api";
const kCanonicalCodexOauthModelKeys = new Set([
  "openai/gpt-6.3-astra",
  "openai/gpt-6.2-astra",
  "openai/gpt-6.1-sol",
  "openai/gpt-6-astra",
  "openai/gpt-6-sol",
  "openai/gpt-6-luna",
  "openai/gpt-5.4-mini",
  "openai/gpt-5.5",
  "openai/gpt-5.6-sol",
  "openai/gpt-5.6-terra",
  "openai/gpt-5.6-luna",
]);

const usesCodexOauth = (modelKey, provider) =>
  provider === "openai-codex" ||
  kCanonicalCodexOauthModelKeys.has(String(modelKey || "").trim());

const validateAnthropicCredentialShape = (varMap) => {
  const anthropicToken = String(varMap.ANTHROPIC_TOKEN || "").trim();
  const anthropicApiKey = String(varMap.ANTHROPIC_API_KEY || "").trim();
  if (
    anthropicToken &&
    !anthropicToken.startsWith(kAnthropicSetupTokenPrefix)
  ) {
    return {
      ok: false,
      status: 400,
      error: `ANTHROPIC_TOKEN must start with ${kAnthropicSetupTokenPrefix}`,
    };
  }
  if (anthropicApiKey && !anthropicApiKey.startsWith(kAnthropicApiKeyPrefix)) {
    return {
      ok: false,
      status: 400,
      error: `ANTHROPIC_API_KEY must start with ${kAnthropicApiKeyPrefix}`,
    };
  }
  return { ok: true };
};

const validateOnboardingInput = ({
  vars,
  modelKey,
  resolveModelProvider,
  hasCodexOauthProfile,
  readOnlyMode = false,
}) => {
  const kMaxOnboardingVars = 64;
  const kMaxEnvKeyLength = 128;
  const kMaxEnvValueLength = 4096;
  if (!Array.isArray(vars)) {
    return { ok: false, status: 400, error: "Missing vars array" };
  }
  if (vars.length > kMaxOnboardingVars) {
    return {
      ok: false,
      status: 400,
      error: `Too many environment variables (max ${kMaxOnboardingVars})`,
    };
  }
  if (
    !readOnlyMode &&
    (!modelKey || typeof modelKey !== "string" || !modelKey.includes("/"))
  ) {
    return { ok: false, status: 400, error: "A model selection is required" };
  }

  for (const entry of vars) {
    const key = String(entry?.key || "");
    const value = String(entry?.value || "");
    if (!key) {
      return { ok: false, status: 400, error: "Each variable must include a key" };
    }
    if (key.length > kMaxEnvKeyLength) {
      return {
        ok: false,
        status: 400,
        error: `Variable key is too long: ${key.slice(0, 32)}...`,
      };
    }
    if (value.length > kMaxEnvValueLength) {
      return {
        ok: false,
        status: 400,
        error: `Value too long for ${key} (max ${kMaxEnvValueLength} chars)`,
      };
    }
  }

  const varMap = Object.fromEntries(vars.map((v) => [v.key, v.value]));
  const anthropicValidation = validateAnthropicCredentialShape(varMap);
  if (!anthropicValidation.ok) return anthropicValidation;
  const githubToken = String(varMap.GITHUB_TOKEN || "");
  const githubRepoInput = String(varMap.GITHUB_WORKSPACE_REPO || "").trim();
  const resolvedProvider = resolveModelProvider(modelKey);
  const selectedProvider = usesCodexOauth(modelKey, resolvedProvider)
    ? "openai-codex"
    : resolvedProvider;
  const hasCodexOauth = hasCodexOauthProfile();
  const hasAnyAi = !!(
    varMap.ANTHROPIC_API_KEY ||
    varMap.ANTHROPIC_TOKEN ||
    varMap.OPENAI_API_KEY ||
    varMap.GEMINI_API_KEY ||
    hasCodexOauth
  );
  const hasAi = (() => {
    if (selectedProvider === "openai-codex") {
      return hasCodexOauth || !!String(varMap.OPENAI_API_KEY || "").trim();
    }
    if (selectedProvider === "anthropic") {
      return !!(varMap.ANTHROPIC_API_KEY || varMap.ANTHROPIC_TOKEN);
    }
    const envKey = getEnvVarForApiKeyProvider(selectedProvider);
    if (envKey) {
      return !!String(varMap[envKey] || "").trim();
    }
    return hasAnyAi;
  })();
  const hasGithub = !!(githubToken && githubRepoInput);

  if (!readOnlyMode && !hasAi) {
    if (selectedProvider === "openai-codex") {
      return {
        ok: false,
        status: 400,
        error: "Connect OpenAI Codex OAuth or add an OpenAI API key before continuing",
      };
    }
    return {
      ok: false,
      status: 400,
      error: `Missing credentials for selected provider "${selectedProvider}"`,
    };
  }
  if (!readOnlyMode && !hasGithub) {
    return {
      ok: false,
      status: 400,
      error: "GitHub token and workspace repo are required",
    };
  }
  if (
    readOnlyMode &&
    ((githubToken && !githubRepoInput) || (!githubToken && githubRepoInput))
  ) {
    return {
      ok: false,
      status: 400,
      error: "Provide both GitHub token and workspace repo, or leave both blank",
    };
  }
  // Channels are optional (2.4): OpenClaw's built-in web chat works without one, so
  // a zero-channel onboarding is a valid "continue with web chat" setup. Only a
  // half-configured Slack pair blocks (checked below) — it could never work.
  const hasSlackBot = Boolean(varMap.SLACK_BOT_TOKEN);
  const hasSlackApp = Boolean(varMap.SLACK_APP_TOKEN);
  if (hasSlackBot !== hasSlackApp) {
    return {
      ok: false,
      status: 400,
      error: hasSlackBot
        ? "Slack needs the app token too (Socket Mode)"
        : "Slack needs the bot token too",
    };
  }

  return {
    ok: true,
    data: {
      varMap,
      githubToken,
      githubRepoInput,
      selectedProvider,
      hasCodexOauth,
      readOnlyMode,
    },
  };
};

module.exports = { validateOnboardingInput };
