"use strict";

const kSecretWords = Object.freeze(
  new Set([
    "password",
    "passwords",
    "passwd",
    "pwd",
    "passphrase",
    "passphrases",
    "secret",
    "secrets",
    "token",
    "tokens",
    "credential",
    "credentials",
    "authorization",
    "bearer",
    "cookie",
    "cookies",
    "pin",
    "pins",
    "passcode",
    "passcodes",
    "otp",
    "apikey",
    "apikeys",
  ]),
);

const kKeyQualifiers = Object.freeze(
  new Set([
    "api",
    "secret",
    "private",
    "access",
    "signing",
    "encryption",
    "master",
    "auth",
    "client",
    "hmac",
    "ssh",
    "trace",
  ]),
);

const kPluralTokenCountWords = Object.freeze(
  new Set([
    "count",
    "counts",
    "total",
    "totals",
    "input",
    "inputs",
    "output",
    "outputs",
    "prompt",
    "prompts",
    "completion",
    "completions",
    "cache",
    "cached",
    "reasoning",
    "thinking",
    "thoughts",
    "used",
    "remaining",
    "usage",
    "budget",
    "budgets",
    "num",
    "number",
    "numbers",
    "avg",
    "sum",
    "max",
    "min",
    "limit",
    "limits",
    "context",
    "audio",
    "prediction",
    "billable",
    "candidates",
  ]),
);

const kSettingSuffixes = Object.freeze(
  new Set([
    "type",
    "types",
    "kind",
    "kinds",
    "name",
    "names",
    "length",
    "lengths",
    "min",
    "max",
    "id",
    "ids",
    "count",
    "counts",
    "limit",
    "limits",
    "budget",
    "budgets",
    "quota",
    "quotas",
    "threshold",
    "thresholds",
    "cap",
    "caps",
    "usage",
    "rate",
    "rates",
    "cost",
    "costs",
    "price",
    "prices",
    "ratio",
    "window",
    "size",
    "sizes",
    "byte",
    "bytes",
    "len",
  ]),
);

const kNonSecretKeyQualifiers = Object.freeze(
  new Set([
    "session",
    "conversation",
    "scope",
    "idempotency",
    "cache",
    "sort",
    "primary",
    "public",
    "foreign",
    "partition",
    "routing",
    "lookup",
    "merge",
    "group",
    "cursor",
    "index",
    "object",
    "storage",
    "bucket",
  ]),
);

const tokenizeKey = (rawKey) => {
  const input = String(rawKey ?? "").trim();
  if (!input) return [];
  const expanded = input
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2");
  return expanded
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
};

const isSensitiveTraceKey = (rawKey) => {
  const tokens = tokenizeKey(rawKey);
  if (tokens.length === 0) return false;

  const last = tokens[tokens.length - 1];

  // Non-secret metadata suffixes (e.g. token_count, token_id, api_key_id,
  // echo_hmac_key_id, password_length, secret_type, token_budget).
  if (kSettingSuffixes.has(last)) {
    return false;
  }

  let matchedSecretWord = false;
  let matchedNonTokensSecret = false;

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (kSecretWords.has(tok)) {
      matchedSecretWord = true;
      if (tok !== "tokens") {
        matchedNonTokensSecret = true;
      }
    } else if ((tok === "key" || tok === "keys") && i > 0) {
      const prev = tokens[i - 1];
      if (kNonSecretKeyQualifiers.has(prev)) {
        continue;
      }
      if (kKeyQualifiers.has(prev)) {
        matchedSecretWord = true;
        matchedNonTokensSecret = true;
      }
    }
  }

  if (!matchedSecretWord) {
    return false;
  }

  // LLM usage counters exclusively use plural "tokens" paired with a count/usage
  // qualifier (e.g. input_tokens, output_tokens, cache_read_input_tokens,
  // cached_tokens, reasoning_tokens, max_tokens, tokens_used). Never exempt
  // singular "token" (e.g. id_token, cache_token, token_input) or non-token
  // secret words (e.g. input_secret, max_password, cache_api_key).
  if (!matchedNonTokensSecret && tokens.some((tok) => kPluralTokenCountWords.has(tok))) {
    return false;
  }

  return true;
};

module.exports = {
  kSecretWords,
  kKeyQualifiers,
  kPluralTokenCountWords,
  kCountWords: kPluralTokenCountWords,
  kSettingSuffixes,
  tokenizeKey,
  isSensitiveTraceKey,
};
