"use strict";

const {
  stripAnsi,
  stripControlChars,
  redactSecretShapes,
  redactCapabilityUrls,
  scrubTokenParams,
} = require("../utils/redact");
const {
  kMaxRedactionDepth,
  kMaxRedactionNodes,
  kMaxEchoDigestsPerSession,
  kTraceBlockMaxBytes,
} = require("./constants");
const { computeEchoDigest } = require("./key-file");
const { isSensitiveTraceKey, kSettingSuffixes, kPluralTokenCountWords, tokenizeKey } = require("./sensitive-key");

class TraceRedactionError extends Error {
  constructor(message, code = "trace_redaction_failed") {
    super(message);
    this.name = "TraceRedactionError";
    this.code = code;
  }
}

const kSchemaTypeWords = Object.freeze(
  new Set(["string", "number", "integer", "boolean", "object", "array", "null"]),
);

const kLabeledStoplist = Object.freeze(
  new Set([
    ...kSchemaTypeWords,
    "undefined",
    "true",
    "false",
    "none",
    "nil",
    "nan",
    "enter",
    "return",
    "escape",
    "tab",
    "space",
    "bearer",
    "basic",
    "digest",
    "oauth",
    "oauth2",
    "apikey",
    "api_key",
    "user_id",
    "session_id",
    "agent_id",
    "run_id",
    "tool_call_id",
    "conversation_key",
    "scope_key",
    "sessionkey",
    "default",
    "example",
    "examples",
    "required",
    "optional",
    "password",
    "passwd",
    "passphrase",
    "secret",
    "token",
    "cookie",
    "credentials",
    "credential",
    "authorization",
    "redacted",
    "[redacted]",
    "unknown",
    "error",
    "success",
    "active",
    "inactive",
    "closed",
    "complete",
    "partial",
    "telegram",
    "discord",
    "slack",
    "openclaw",
    "alphaclaw",
    "gbrain",
    "anthropic",
    "openai",
    "google",
    "gemini",
    "claude",
    "bedrock",
    "vertex",
    "openrouter",
    "deepseek",
    "mistral",
    "cohere",
    "groq",
    "xai",
    "ollama",
    "sqlite",
    "zst_archive",
    "cold_archive",
    "reconciled",
    "transcript",
    "trajectory",
    "session",
    "system",
    "assistant",
    "user",
    "tool_call",
    "tool_result",
    "thinking",
    "redacted_thinking",
    "compaction",
    "session_event",
    "gap_marker",
    "localhost",
    "utf-8",
    "utf8",
    "application/json",
    "text/plain",
  ]),
);

const kSessionKeyLikePattern = /^agent:[^:\s]+:/i;
const kIsoDateLikePattern = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
const kRedactedPlaceholderPattern = /^(?:\[REDACTED[^\]]*\]|<OMITTED:[^>]+>|\*+|x{6,})$/i;
const kPemBlockPattern = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;

const kVendorPatterns = [
  { rule: "vendor", pattern: /\bsk-(?:ant|proj|svcacct|admin)-[A-Za-z0-9_-]{10,}\b/g },
  { rule: "vendor", pattern: /\b(?:sk|rk|pk)-[A-Za-z0-9_-]{10,}\b/g },
  { rule: "vendor", pattern: /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{10,}\b/g },
  { rule: "vendor", pattern: /\b(?:xai|glpat|csk)-[A-Za-z0-9_-]{16,}\b/g },
  { rule: "vendor", pattern: /\b(?:gsk|whsec|sbp|r8|shpat|shpss|hf|npm)_[A-Za-z0-9_-]{16,}\b/g },
  { rule: "vendor", pattern: /\b(?:pypi|dop_v1|lin_api)_[A-Za-z0-9_-]{16,}\b/g },
  { rule: "vendor", pattern: /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b/g },
  { rule: "vendor", pattern: /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g },
  { rule: "vendor", pattern: /\bAIza[0-9A-Za-z_-]{30,}\b/g },
  { rule: "vendor", pattern: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g },
  { rule: "vendor", pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g },
  { rule: "vendor", pattern: /\b\d{8,10}:AA[A-Za-z0-9_-]{33}\b/g },
  { rule: "vendor", pattern: /\bxox[a-z]-[A-Za-z0-9-]{10,}\b/g },
  { rule: "vendor", pattern: /\bxapp-[A-Za-z0-9-]{10,}\b/g },
  { rule: "vendor", pattern: /\bAKIA[0-9A-Z]{16}\b/g },
  { rule: "vendor", pattern: /\b(?:at_live|arcap|arat|arrt|arc)_[A-Za-z0-9_-]{16,}\b/g },
  { rule: "vendor", pattern: /https:\/\/hooks\.slack\.com\/services\/\S+/g },
];

const kAuthSchemePattern = /\b(Bearer|Basic)\s+([A-Za-z0-9._~+\/=-]{8,})/gi;
const kCredentialUrlUserinfoPattern = /(\b[a-z][a-z0-9+.-]{0,31}:\/\/)([^/\s@]+)@/gi;
const kQueryParamSecretPattern =
  /([?&](?:sig|signature|token|bootstrapToken|key|apikey|api_key|access_token|refresh_token|password|passwd|pwd|secret|client_secret|pin|otp|passcode|cookie|X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token|X-Goog-Signature)=)([^&\s"'<>#;]+)/gi;
const kBareTokenParamPattern = /((?:^|[#?&\s])(?:bootstrapToken|token)=)([^\s&#;"'<>]+)/gim;
const kCapabilityUrlPattern = /\bhttps?:\/\/[^\s/?#"'<>]+(\/[^\s?#"'<>]*)/gi;
const kBareRescuePathPattern = /(\/rescue\/)([A-Za-z0-9_.~-]{12,})/gi;
const kHeaderSecretPattern = /\b(set-cookie|cookie|authorization|x-api-key)\s*:\s*([^\r\n]+)/gi;

const isCapabilityTokenSegment = (segment) => {
  if (segment.length < 16 || !/^[A-Za-z0-9_.~-]+$/.test(segment)) return false;
  if (/^[0-9a-f]+$/i.test(segment)) return segment.length >= 48;
  const digits = /\d/.test(segment);
  if (/[a-z]/.test(segment) && /[A-Z]/.test(segment) && digits) return true;
  return segment.length >= 24 && /^[A-Za-z0-9_]+$/.test(segment) && digits && /[A-Za-z]/.test(segment);
};

const isSensitiveEnvPairKey = (rawKey) => {
  if (isSensitiveTraceKey(rawKey)) return true;
  const text = String(rawKey ?? "").trim();
  if (!text) return false;
  return /(?:^|[_-])(?:dsn|(?:database|db)[_-]?ur[il]|connection[_-]?string|signature)(?:$|[_-])/i.test(text);
};

// Inline labeled assignments: KEY=VALUE, key: "value", key='value', "pin": 482910, pass=SECRET;
const kInlineAssignPattern =
  /(?:^|[\s;,(\[{])["']?([A-Za-z][A-Za-z0-9_.-]{1,63})["']?\s*([:=])\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s;&,}\]\r\n]+))/g;
// CLI secret flags with space-separated or '=' values: --password secret, --password=secret, --api-key="val"
const kCliFlagSecretPattern =
  /(?:^|[\s;|&(])(--?(?:password|passwd|pwd|passphrase|secret|api[-_]?key|apikey|access[-_]?token|refresh[-_]?token|auth[-_]?token|bearer[-_]?token|client[-_]?secret|private[-_]?key|token))(\s+|=)(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s;|&'"\r\n]+))/gi;
const kArgvSecretFlagPattern =
  /^--?(?:password|passwd|pwd|passphrase|secret|api[-_]?key|apikey|access[-_]?token|refresh[-_]?token|auth[-_]?token|bearer[-_]?token|client[-_]?secret|private[-_]?key|token)$/i;
const kPassphraseLinePattern =
  /\b([A-Za-z0-9_.-]*passphrase)\s*[:=]\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^;\r\n]+))/gi;
const kTrailingDanglingPattern =
  /(?:^|[\s\n])([A-Za-z][A-Za-z0-9_.-]{1,48})(?:\s+is)?\s*[:=]\s*$/i;

const shannonEntropy = (text) => {
  if (!text) return 0;
  const freq = new Map();
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    freq.set(ch, (freq.get(ch) || 0) + 1);
  }
  let entropy = 0;
  const len = text.length;
  for (const count of freq.values()) {
    const p = count / len;
    entropy -= p * Math.log2(p);
  }
  return entropy;
};

const isStoplistCandidate = (candidate, { suppressSchemaVocab = false } = {}) => {
  const lower = candidate.toLowerCase();
  if (kLabeledStoplist.has(lower)) return true;
  if (suppressSchemaVocab && kSchemaTypeWords.has(lower)) return true;
  if (kSessionKeyLikePattern.test(candidate)) return true;
  if (kIsoDateLikePattern.test(candidate)) return true;
  if (kRedactedPlaceholderPattern.test(candidate)) return true;
  return false;
};

class EchoSet {
  constructor({ keyBytes, initialDigests = [], maxSize = kMaxEchoDigestsPerSession } = {}) {
    if (!Buffer.isBuffer(keyBytes) || keyBytes.length === 0) {
      throw new TraceRedactionError("EchoSet requires echo HMAC key bytes.");
    }
    this.keyBytes = keyBytes;
    this.maxSize = maxSize;
    this.digests = new Map();
    this.delta = [];
    this.overflow = false;
    this.hasHydratedDigests = false;
    this.maxWordsObserved = 1;
    // Process-local ephemeral plaintext set strictly for post-serialization leak assertion.
    this.ephemeralPlaintexts = new Set();

    for (const digest of initialDigests) {
      if (typeof digest !== "string" || !digest) continue;
      if (this.digests.size >= this.maxSize) {
        const oldest = this.digests.keys().next().value;
        this.digests.delete(oldest);
        this.overflow = true;
      }
      this.digests.set(digest.toLowerCase(), true);
      this.hasHydratedDigests = true;
    }
    if (this.hasHydratedDigests) {
      this.maxWordsObserved = 6;
    }
  }

  get size() {
    return this.digests.size;
  }

  hasDigest(digest) {
    if (!this.digests.has(digest)) return false;
    this.digests.delete(digest);
    this.digests.set(digest, true);
    return true;
  }

  digestOf(candidate) {
    return computeEchoDigest(this.keyBytes, candidate);
  }

  _recordDigest(digest) {
    if (this.digests.has(digest)) {
      this.digests.delete(digest);
      this.digests.set(digest, true);
      return;
    }
    if (this.digests.size >= this.maxSize) {
      const oldest = this.digests.keys().next().value;
      this.digests.delete(oldest);
      this.overflow = true;
    }
    this.digests.set(digest, true);
    this.delta.push(digest);
  }

  harvest(rawValue, { isLabeledOrVendor = false, suppressSchemaVocab = false } = {}) {
    const candidate = String(rawValue ?? "").trim();
    if (candidate.length < 6 || candidate.length > 512) return false;
    if (isStoplistCandidate(candidate, { suppressSchemaVocab })) return false;
    if (!isLabeledOrVendor && shannonEntropy(candidate) < 3.5) return false;

    this._recordDigest(this.digestOf(candidate));

    // Extract word spans so passphrases longer than the 6-word hydrated sliding
    // window still match completely after cursor hydration via overlapping 6-word shingles.
    const wordSpans = [];
    const spanRe = /\S+/g;
    let m;
    while ((m = spanRe.exec(candidate)) !== null) {
      wordSpans.push({ start: m.index, end: m.index + m[0].length, text: m[0] });
    }
    const wordCount = wordSpans.length;
    if (wordCount > 6) {
      const shingleStarts = [];
      for (let start = 0; start + 6 <= wordCount && shingleStarts.length < 15; start += 5) {
        shingleStarts.push(start);
      }
      const tailStart = wordCount - 6;
      if (shingleStarts[shingleStarts.length - 1] !== tailStart) {
        shingleStarts.push(tailStart);
      }
      for (const start of shingleStarts) {
        const rawSlice = candidate.slice(wordSpans[start].start, wordSpans[start + 5].end);
        if (rawSlice.length >= 6 && rawSlice.length <= 512) {
          this._recordDigest(this.digestOf(rawSlice));
        }
        const normalized = wordSpans
          .slice(start, start + 6)
          .map((w) => w.text)
          .join(" ");
        if (normalized !== rawSlice && normalized.length >= 6 && normalized.length <= 512) {
          this._recordDigest(this.digestOf(normalized));
        }
      }
    }

    if (wordCount > this.maxWordsObserved) {
      this.maxWordsObserved = Math.min(6, wordCount);
    }
    if (this.ephemeralPlaintexts.size < this.maxSize) {
      this.ephemeralPlaintexts.add(candidate);
    }
    return true;
  }

  drainDelta() {
    if (this.delta.length === 0) return [];
    const out = this.delta.slice();
    this.delta.length = 0;
    return out;
  }

  allDigests() {
    return [...this.digests.keys()];
  }

  matchText(text) {
    if (this.digests.size === 0 || typeof text !== "string" || text.length < 6) {
      return [];
    }
    const spans = [];
    const trimmed = text.trim();
    if (trimmed.length >= 6 && trimmed.length <= 512) {
      if (this.hasDigest(this.digestOf(trimmed))) {
        const start = text.indexOf(trimmed);
        spans.push({ start, end: start + trimmed.length, rule: "echo", replacement: "[REDACTED:echo]" });
        return spans;
      }
    }

    // Delimiter-split token scan (preserves internal apostrophes like mySecret's123).
    const delimRe = /[^\s=:&?;,/()\[\]{}<>\\]+/g;
    let match;
    while ((match = delimRe.exec(text)) !== null) {
      const rawToken = match[0];
      const tokenStart = match.index;
      if (rawToken.length >= 6 && rawToken.length <= 512 && this.hasDigest(this.digestOf(rawToken))) {
        spans.push({
          start: tokenStart,
          end: tokenStart + rawToken.length,
          rule: "echo",
          replacement: "[REDACTED:echo]",
        });
        continue;
      }
      // Strip outer quotes / trailing sentence punctuation while keeping internal apostrophes.
      let left = 0;
      let right = rawToken.length;
      while (left < right && (rawToken[left] === '"' || rawToken[left] === "'" || rawToken[left] === "`")) {
        left += 1;
      }
      while (
        right > left &&
        (rawToken[right - 1] === '"' ||
          rawToken[right - 1] === "'" ||
          rawToken[right - 1] === "`" ||
          rawToken[right - 1] === "." ||
          rawToken[right - 1] === "!" ||
          rawToken[right - 1] === "?")
      ) {
        right -= 1;
      }
      const stripped = rawToken.slice(left, right);
      if (
        stripped.length >= 6 &&
        stripped.length <= 512 &&
        stripped.length !== rawToken.length &&
        this.hasDigest(this.digestOf(stripped))
      ) {
        spans.push({
          start: tokenStart + left,
          end: tokenStart + right,
          rule: "echo",
          replacement: "[REDACTED:echo]",
        });
      }
    }

    // Whole whitespace-delimited single-word check for credentials containing
    // internal delimiters (such as base64 strings with '/' or '=') that delimRe splits.
    // Bounded to the survivable block budget (kTraceBlockMaxBytes + 4096) so large
    // lines stay fast while every survivable byte is checked with zero fail-open cap.
    const wsScanText =
      text.length > kTraceBlockMaxBytes + 4096
        ? text.slice(0, kTraceBlockMaxBytes + 4096)
        : text;
    const kvDigestMemo = new Map();
    const matchesCandidateCached = (candidate) => {
      if (kvDigestMemo.has(candidate)) return kvDigestMemo.get(candidate);
      const hit = this.hasDigest(this.digestOf(candidate));
      if (kvDigestMemo.size < 8192) kvDigestMemo.set(candidate, hit);
      return hit;
    };
    const probeValueSlice = (rawWord, wordStart, rawStart, rawEnd) => {
      let vStart = rawStart;
      let vEnd = rawEnd;
      while (vStart < vEnd && (rawWord[vStart] === '"' || rawWord[vStart] === "'" || rawWord[vStart] === "`")) {
        vStart += 1;
      }
      while (
        vEnd > vStart &&
        (rawWord[vEnd - 1] === '"' ||
          rawWord[vEnd - 1] === "'" ||
          rawWord[vEnd - 1] === "`" ||
          rawWord[vEnd - 1] === ";" ||
          rawWord[vEnd - 1] === ",")
      ) {
        vEnd -= 1;
      }
      const subLen = vEnd - vStart;
      if (subLen < 6 || subLen > 512) return;
      const sub = rawWord.slice(vStart, vEnd);
      if (matchesCandidateCached(sub)) {
        spans.push({
          start: wordStart + vStart,
          end: wordStart + vEnd,
          rule: "echo",
          replacement: "[REDACTED:echo]",
        });
      }
    };

    const wsWordRe = /\S+/g;
    while ((match = wsWordRe.exec(wsScanText)) !== null) {
      const rawWord = match[0];
      if (!/[=:&?;,/()\[\]{}<>\\]/.test(rawWord)) continue;
      const wordStart = match.index;
      if (rawWord.length >= 6 && rawWord.length <= 512 && matchesCandidateCached(rawWord)) {
        spans.push({ start: wordStart, end: wordStart + rawWord.length, rule: "echo", replacement: "[REDACTED:echo]" });
        continue;
      }
      let l = 0;
      let r = rawWord.length;
      while (l < r && (rawWord[l] === '"' || rawWord[l] === "'" || rawWord[l] === "`" || rawWord[l] === "(" || rawWord[l] === "[")) l += 1;
      while (
        r > l &&
        (rawWord[r - 1] === '"' ||
          rawWord[r - 1] === "'" ||
          rawWord[r - 1] === "`" ||
          rawWord[r - 1] === "." ||
          rawWord[r - 1] === "," ||
          rawWord[r - 1] === ";" ||
          rawWord[r - 1] === "!" ||
          rawWord[r - 1] === "?" ||
          rawWord[r - 1] === ")" ||
          rawWord[r - 1] === "]")
      ) {
        r -= 1;
      }
      const inner = rawWord.slice(l, r);
      if (inner.length >= 6 && inner.length <= 512 && inner.length !== rawWord.length && matchesCandidateCached(inner)) {
        spans.push({ start: wordStart + l, end: wordStart + r, rule: "echo", replacement: "[REDACTED:echo]" });
        continue;
      }
      // Split whitespace token once into '&'/'#' segments (O(N)) and probe at most O(1)
      // delimiter positions per segment (first/last '=' or ':' and after '?'), preventing
      // both quadratic scanning and unbounded HMAC hashing on repeated delimiters without failing open.
      let segStart = l;
      while (segStart < r) {
        let segEnd = segStart;
        while (segEnd < r && rawWord[segEnd] !== "&" && rawWord[segEnd] !== "#") {
          segEnd += 1;
        }
        if (segEnd - segStart >= 7) {
          probeValueSlice(rawWord, wordStart, segStart, segEnd);
          const qIdx = rawWord.indexOf("?", segStart);
          const searchFrom = qIdx !== -1 && qIdx < segEnd ? qIdx + 1 : segStart;
          if (searchFrom > segStart) {
            probeValueSlice(rawWord, wordStart, searchFrom, segEnd);
          }
          const firstEq = rawWord.indexOf("=", searchFrom);
          if (firstEq !== -1 && firstEq < segEnd) {
            probeValueSlice(rawWord, wordStart, firstEq + 1, segEnd);
          }
          const firstColon = rawWord.indexOf(":", searchFrom);
          if (firstColon !== -1 && firstColon < segEnd) {
            probeValueSlice(rawWord, wordStart, firstColon + 1, segEnd);
          }
          // Strip trailing base64 '=' padding before finding the last key= or key: prefix near segEnd.
          let tailEnd = segEnd;
          while (tailEnd > searchFrom && rawWord[tailEnd - 1] === "=") {
            tailEnd -= 1;
          }
          const tailMin = Math.max(searchFrom, segEnd - 520);
          const lastEq = rawWord.lastIndexOf("=", tailEnd - 1);
          if (lastEq >= tailMin && lastEq !== firstEq) {
            probeValueSlice(rawWord, wordStart, lastEq + 1, segEnd);
          }
          const lastColon = rawWord.lastIndexOf(":", tailEnd - 1);
          if (lastColon >= tailMin && lastColon !== firstColon) {
            probeValueSlice(rawWord, wordStart, lastColon + 1, segEnd);
          }
        }
        segStart = segEnd + 1;
      }
    }

    // Multiword sliding windows for multiword passphrases.
    // Scan in overlapping 64 KiB chunks across the entire survivable block budget
    // (kMaxBlockBytes + 4096) so resumed passphrases never slip past long tool outputs.
    if (this.maxWordsObserved >= 2) {
      const maxScanLen = Math.min(text.length, kTraceBlockMaxBytes + 4096);
      const chunkLen = 65536;
      const chunkOverlap = 1024;
      const maxWin = Math.min(this.maxWordsObserved, 6);
      for (let chunkStart = 0; chunkStart < maxScanLen; chunkStart += chunkLen - chunkOverlap) {
        const chunkEnd = Math.min(maxScanLen, chunkStart + chunkLen);
        const segment = chunkStart === 0 && chunkEnd === text.length ? text : text.slice(chunkStart, chunkEnd);
        const words = [];
        const wordRe = /\S+/g;
        while ((match = wordRe.exec(segment)) !== null) {
          words.push({ start: match.index, end: match.index + match[0].length });
        }
        for (let i = 0; i < words.length; i += 1) {
          for (let len = 2; len <= maxWin && i + len <= words.length; len += 1) {
            const wStart = words[i].start;
            const wEnd = words[i + len - 1].end;
            if (wEnd - wStart > 512) break;
            const slice = segment.slice(wStart, wEnd);
            if (this.hasDigest(this.digestOf(slice))) {
              spans.push({
                start: chunkStart + wStart,
                end: chunkStart + wEnd,
                rule: "echo",
                replacement: "[REDACTED:echo]",
              });
              continue;
            }
            // Strip outer quotes/punctuation on multiword span edges.
            let l = 0;
            let r = slice.length;
            while (l < r && (slice[l] === '"' || slice[l] === "'" || slice[l] === "(" || slice[l] === "[")) {
              l += 1;
            }
            while (
              r > l &&
              (slice[r - 1] === '"' ||
                slice[r - 1] === "'" ||
                slice[r - 1] === "." ||
                slice[r - 1] === "," ||
                slice[r - 1] === ";" ||
                slice[r - 1] === "!" ||
                slice[r - 1] === "?" ||
                slice[r - 1] === ")" ||
                slice[r - 1] === "]")
            ) {
              r -= 1;
            }
            const inner = slice.slice(l, r);
            if (inner.length >= 6 && inner.length !== slice.length && this.hasDigest(this.digestOf(inner))) {
              spans.push({
                start: chunkStart + wStart + l,
                end: chunkStart + wStart + r,
                rule: "echo",
                replacement: "[REDACTED:echo]",
              });
            }
          }
        }
        if (chunkEnd >= maxScanLen) break;
      }
    }

    return spans;
  }
}

const isInlineSecretLabel = (label, separator) => {
  const lower = String(label || "").toLowerCase();
  if (lower === "pass" && separator === "=") return true;
  return isSensitiveTraceKey(label);
};

const collectStringSpans = (
  text,
  { leadingDangling = null, echoSet = null, allowEchoHarvest = true, suppressSchemaVocab = false } = {},
) => {
  const spans = [];
  const harvested = [];
  let trailingDanglingLabel = null;

  if (!text) return { spans, harvested, trailingDanglingLabel };

  // 0. Leading dangling label from previous event (e.g. prev ended with "password:").
  if (leadingDangling) {
    const trimmed = text.trim();
    const wordCount = trimmed ? trimmed.split(/\s+/).length : 0;
    const looksLikeProseSentence = wordCount >= 4 && /[.?!]$/.test(trimmed);
    if (
      trimmed.length >= 4 &&
      trimmed.length <= 160 &&
      wordCount <= 6 &&
      !looksLikeProseSentence &&
      !trimmed.includes("\n") &&
      !kRedactedPlaceholderPattern.test(trimmed) &&
      !isStoplistCandidate(trimmed, { suppressSchemaVocab })
    ) {
      const start = text.indexOf(trimmed);
      spans.push({
        start,
        end: start + trimmed.length,
        rule: "dangling",
        replacement: "[REDACTED:labeled]",
      });
      if (allowEchoHarvest) {
        harvested.push({ value: trimmed, isLabeledOrVendor: true });
        if (echoSet) {
          echoSet.harvest(trimmed, { isLabeledOrVendor: true, suppressSchemaVocab });
        }
      }
      return { spans, harvested, trailingDanglingLabel: null };
    }
  }

  // 1. PEM private keys.
  kPemBlockPattern.lastIndex = 0;
  let m;
  while ((m = kPemBlockPattern.exec(text)) !== null) {
    spans.push({
      start: m.index,
      end: m.index + m[0].length,
      rule: "pem",
      replacement: "[REDACTED:pem_key]",
    });
  }

  // 2. Vendor secret shapes.
  for (const { rule, pattern } of kVendorPatterns) {
    pattern.lastIndex = 0;
    while ((m = pattern.exec(text)) !== null) {
      spans.push({
        start: m.index,
        end: m.index + m[0].length,
        rule,
        replacement: "[REDACTED:secret]",
      });
      if (allowEchoHarvest) {
        harvested.push({ value: m[0], isLabeledOrVendor: true });
      }
    }
  }

  // 3. Bearer / Basic auth tokens.
  kAuthSchemePattern.lastIndex = 0;
  while ((m = kAuthSchemePattern.exec(text)) !== null) {
    const valueStart = m.index + m[0].length - m[2].length;
    spans.push({
      start: valueStart,
      end: valueStart + m[2].length,
      rule: "auth_header",
      replacement: "[REDACTED:secret]",
    });
    if (allowEchoHarvest) {
      harvested.push({ value: m[2], isLabeledOrVendor: true });
    }
  }

  // 4. Credential URL userinfo (scheme://user:pass@host).
  kCredentialUrlUserinfoPattern.lastIndex = 0;
  while ((m = kCredentialUrlUserinfoPattern.exec(text)) !== null) {
    const userinfoStart = m.index + m[1].length;
    const userinfo = m[2];
    spans.push({
      start: userinfoStart,
      end: userinfoStart + userinfo.length,
      rule: "url_userinfo",
      replacement: "[REDACTED:secret]",
    });
    if (allowEchoHarvest) {
      const colonIdx = userinfo.indexOf(":");
      const secretPart = colonIdx >= 0 ? userinfo.slice(colonIdx + 1) : userinfo;
      if (secretPart.length >= 6) {
        harvested.push({ value: secretPart, isLabeledOrVendor: true });
      }
    }
  }

  // 5. Query params & bare token= params.
  for (const re of [kQueryParamSecretPattern, kBareTokenParamPattern]) {
    re.lastIndex = 0;
    while ((m = re.exec(text)) !== null) {
      const val = m[2];
      if (!val || kRedactedPlaceholderPattern.test(val)) continue;
      const valStart = m.index + m[1].length;
      spans.push({
        start: valStart,
        end: valStart + val.length,
        rule: "query_param",
        replacement: "[REDACTED:secret]",
      });
      if (allowEchoHarvest) {
        harvested.push({ value: val, isLabeledOrVendor: true });
      }
    }
  }

  // 5b. Capability URL path tokens (e.g. /rescue/<token>, wake webhook paths).
  kCapabilityUrlPattern.lastIndex = 0;
  while ((m = kCapabilityUrlPattern.exec(text)) !== null) {
    const pathPart = m[1];
    const pathOffset = m.index + (m[0].length - pathPart.length);
    let segCursor = 0;
    const segments = pathPart.split("/");
    for (let si = 0; si < segments.length; si += 1) {
      const seg = segments[si];
      const segStart = pathOffset + segCursor;
      segCursor += seg.length + 1;
      if (!seg || kRedactedPlaceholderPattern.test(seg)) continue;
      const prevSeg = si > 0 ? segments[si - 1].toLowerCase() : "";
      const isRescueToken = prevSeg === "rescue" && seg.length >= 12 && /^[A-Za-z0-9_.~-]+$/.test(seg);
      if (isRescueToken || isCapabilityTokenSegment(seg)) {
        spans.push({
          start: segStart,
          end: segStart + seg.length,
          rule: "url_capability",
          replacement: "[REDACTED:url_capability]",
        });
        if (allowEchoHarvest) {
          harvested.push({ value: seg, isLabeledOrVendor: true });
        }
      }
    }
  }

  // 5c. Bare /rescue/<token> capability paths (even without https:// scheme).
  kBareRescuePathPattern.lastIndex = 0;
  while ((m = kBareRescuePathPattern.exec(text)) !== null) {
    const seg = m[2];
    if (!seg || kRedactedPlaceholderPattern.test(seg)) continue;
    const segStart = m.index + m[1].length;
    spans.push({
      start: segStart,
      end: segStart + seg.length,
      rule: "url_capability",
      replacement: "[REDACTED:url_capability]",
    });
    if (allowEchoHarvest) {
      harvested.push({ value: seg, isLabeledOrVendor: true });
    }
  }

  // 6. Sensitive HTTP headers (Cookie, Set-Cookie, Authorization, X-Api-Key).
  kHeaderSecretPattern.lastIndex = 0;
  while ((m = kHeaderSecretPattern.exec(text)) !== null) {
    const val = m[2].trim();
    if (!val || kRedactedPlaceholderPattern.test(val)) continue;
    const valOffset = m[0].indexOf(m[2]);
    const valStart = m.index + valOffset;
    spans.push({
      start: valStart,
      end: valStart + m[2].length,
      rule: "header",
      replacement: "[REDACTED:header]",
    });
    if (allowEchoHarvest) {
      const bearerStripped = val.replace(/^(?:Bearer|Basic)\s+/i, "").trim();
      harvested.push({ value: bearerStripped || val, isLabeledOrVendor: true });
    }
  }

  // 7. Passphrase assignments (may contain spaces until newline/semicolon).
  kPassphraseLinePattern.lastIndex = 0;
  while ((m = kPassphraseLinePattern.exec(text)) !== null) {
    const label = m[1];
    if (!isSensitiveTraceKey(label)) continue;
    const val = (m[2] ?? m[3] ?? m[4] ?? "").trim();
    if (!val || kRedactedPlaceholderPattern.test(val)) continue;
    const rawMatchedVal = m[2] ?? m[3] ?? m[4];
    const relIdx = m[0].lastIndexOf(rawMatchedVal);
    const valStart = m.index + relIdx;
    spans.push({
      start: valStart,
      end: valStart + rawMatchedVal.length,
      rule: "labeled",
      replacement: "[REDACTED:labeled]",
    });
    if (allowEchoHarvest) {
      harvested.push({ value: val, isLabeledOrVendor: true });
    }
  }

  // 8. General inline labeled assignments (key=value, key: value).
  kInlineAssignPattern.lastIndex = 0;
  while ((m = kInlineAssignPattern.exec(text)) !== null) {
    const label = m[1];
    const sep = m[2];
    if (!isInlineSecretLabel(label, sep)) continue;
    const rawVal = m[3] ?? m[4] ?? m[5] ?? "";
    const trimmedVal = rawVal.trim();
    if (!trimmedVal || kRedactedPlaceholderPattern.test(trimmedVal)) continue;
    if (isStoplistCandidate(trimmedVal, { suppressSchemaVocab })) continue;
    const relIdx = m[0].lastIndexOf(rawVal);
    const valStart = m.index + relIdx;
    spans.push({
      start: valStart,
      end: valStart + rawVal.length,
      rule: "labeled",
      replacement: "[REDACTED:labeled]",
    });
    if (allowEchoHarvest) {
      harvested.push({ value: trimmedVal, isLabeledOrVendor: true });
    }
  }

  // 8b. CLI secret flags (--password secret, --password=secret, --api-key="val", --token val).
  kCliFlagSecretPattern.lastIndex = 0;
  while ((m = kCliFlagSecretPattern.exec(text)) !== null) {
    const sep = m[2];
    const rawVal = m[3] ?? m[4] ?? m[5] ?? "";
    const trimmedVal = rawVal.trim();
    if (!trimmedVal || kRedactedPlaceholderPattern.test(trimmedVal)) continue;
    // Skip an unquoted following flag after whitespace (e.g. "--password --help") or stoplist placeholder.
    if (sep !== "=" && m[5] !== undefined && trimmedVal.startsWith("-")) continue;
    if (isStoplistCandidate(trimmedVal, { suppressSchemaVocab })) continue;
    const relIdx = m[0].lastIndexOf(rawVal);
    const valStart = m.index + relIdx;
    spans.push({
      start: valStart,
      end: valStart + rawVal.length,
      rule: "labeled",
      replacement: "[REDACTED:labeled]",
    });
    if (allowEchoHarvest) {
      harvested.push({ value: trimmedVal, isLabeledOrVendor: true });
    }
  }

  // 9. Harvest before echo scan so later occurrences in the SAME string are also caught.
  if (echoSet && allowEchoHarvest) {
    for (const item of harvested) {
      echoSet.harvest(item.value, {
        isLabeledOrVendor: item.isLabeledOrVendor,
        suppressSchemaVocab,
      });
    }
  }

  // 10. Echo-set scan.
  if (echoSet && echoSet.size > 0) {
    const echoSpans = echoSet.matchText(text);
    for (const sp of echoSpans) {
      spans.push(sp);
    }
  }

  // 11. Detect trailing dangling secret label (only if no value followed on the last line).
  const danglingMatch = kTrailingDanglingPattern.exec(text);
  if (danglingMatch && isSensitiveTraceKey(danglingMatch[1])) {
    trailingDanglingLabel = danglingMatch[1].toLowerCase();
  }

  return { spans, harvested, trailingDanglingLabel };
};

const applySpans = (text, spans, counts) => {
  if (spans.length === 0) return text;
  const sorted = spans
    .filter((s) => s.start >= 0 && s.end > s.start && s.end <= text.length)
    .sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));
  const merged = [];
  for (const sp of sorted) {
    const prev = merged[merged.length - 1];
    if (!prev || sp.start >= prev.end) {
      merged.push({ ...sp });
    } else if (sp.end > prev.end) {
      prev.end = sp.end;
    }
  }
  let out = "";
  let cursor = 0;
  for (const sp of merged) {
    out += text.slice(cursor, sp.start) + sp.replacement;
    cursor = sp.end;
    counts[sp.rule] = (counts[sp.rule] || 0) + 1;
  }
  out += text.slice(cursor);
  return out;
};

const planRedaction = (
  rawText,
  {
    leadingDangling = null,
    echoSet = null,
    allowEchoHarvest = true,
    suppressSchemaVocab = false,
    projectedKey = null,
  } = {},
) => {
  const normalized = stripControlChars(stripAnsi(String(rawText ?? "")));
  const counts = {};
  if (!normalized) {
    return {
      text: normalized,
      redacted: false,
      counts,
      trailingDanglingLabel: null,
    };
  }

  const primary = collectStringSpans(normalized, {
    leadingDangling,
    echoSet,
    allowEchoHarvest,
    suppressSchemaVocab,
  });
  const combinedSpans = primary.spans.slice();

  // Dual-pass projected key scan: project matches from `${key}: ${val}` back onto `val`.
  if (projectedKey && typeof projectedKey === "string") {
    const prefix = projectedKey + ": ";
    const projectedInput = prefix + normalized;
    const projected = collectStringSpans(projectedInput, {
      leadingDangling: null,
      echoSet,
      allowEchoHarvest,
      suppressSchemaVocab,
    });
    for (const sp of projected.spans) {
      if (sp.end <= prefix.length) continue;
      const mappedStart = Math.max(0, sp.start - prefix.length);
      const mappedEnd = sp.end - prefix.length;
      if (mappedEnd > mappedStart) {
        combinedSpans.push({
          start: mappedStart,
          end: mappedEnd,
          rule: sp.rule,
          replacement: sp.replacement,
        });
      }
    }
  }

  let redactedText = applySpans(normalized, combinedSpans, counts);

  // Backstop via AlphaClaw's shared redact.js secret-shape patterns,
  // preserving already-redacted [REDACTED:*] markers cleanly.
  const backstopCandidate = redactedText.replace(/\[REDACTED:[a-z_]+\]/g, "***");
  const backstopChecked = redactCapabilityUrls(redactSecretShapes(scrubTokenParams(backstopCandidate)));
  if (backstopChecked !== backstopCandidate) {
    counts.backstop = (counts.backstop || 0) + 1;
    redactedText = backstopChecked;
  }

  return {
    text: redactedText,
    redacted: Object.keys(counts).length > 0,
    counts,
    trailingDanglingLabel: primary.trailingDanglingLabel,
  };
};

const isPlainObject = (v) => {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

const isJsonSchemaObject = (obj) => {
  if (!isPlainObject(obj)) return false;
  if (typeof obj.$schema === "string") return true;
  if (isPlainObject(obj.properties)) return true;
  if (typeof obj.type === "string" && kSchemaTypeWords.has(obj.type)) {
    return (
      Object.hasOwn(obj, "default") ||
      Object.hasOwn(obj, "example") ||
      Object.hasOwn(obj, "examples") ||
      Object.hasOwn(obj, "enum") ||
      Object.hasOwn(obj, "const") ||
      Object.hasOwn(obj, "description") ||
      Object.hasOwn(obj, "items") ||
      Object.hasOwn(obj, "required") ||
      Object.hasOwn(obj, "format") ||
      Object.hasOwn(obj, "minLength") ||
      Object.hasOwn(obj, "maxLength")
    );
  }
  return false;
};

const isExclusionOnlyKey = (key, { isNumber = false } = {}) => {
  const tokens = tokenizeKey(key);
  if (tokens.length === 0) return false;
  const last = tokens[tokens.length - 1];
  if (kSettingSuffixes.has(last)) return true;
  if (!isNumber) return false;
  return tokens.includes("tokens") && tokens.some((tok) => kPluralTokenCountWords.has(tok));
};

const mergeCounts = (target, addition) => {
  for (const [k, v] of Object.entries(addition || {})) {
    target[k] = (target[k] || 0) + v;
  }
};

// Strictly iterative structured redaction with depth (128) & node (25,000) caps.
const redactStructuredValue = (
  input,
  {
    echoSet = null,
    leadingDangling = null,
    maxDepth = kMaxRedactionDepth,
    maxNodes = kMaxRedactionNodes,
  } = {},
) => {
  const counts = {};
  let depthTruncated = false;
  let nodesVisited = 0;
  let trailingDanglingLabel = null;

  const redactPrimitiveAsKeySecret = (val, suppressSchemaVocab) => {
    const asStr = String(val);
    if (echoSet) {
      echoSet.harvest(asStr, { isLabeledOrVendor: true, suppressSchemaVocab });
    }
    counts["key"] = (counts["key"] || 0) + 1;
    return "[REDACTED:key]";
  };

  if (typeof input === "string") {
    const trimmed = input.trim();
    if (
      trimmed.length >= 2 &&
      ((trimmed[0] === "{" && trimmed[trimmed.length - 1] === "}") ||
        (trimmed[0] === "[" && trimmed[trimmed.length - 1] === "]"))
    ) {
      try {
        const parsedJson = JSON.parse(trimmed);
        if (parsedJson && typeof parsedJson === "object") {
          const sub = redactStructuredValue(parsedJson, {
            echoSet,
            leadingDangling: null,
            maxDepth,
            maxNodes,
          });
          if (sub.redacted || sub.depthTruncated) {
            return {
              value: JSON.stringify(sub.value),
              redacted: true,
              counts: sub.counts,
              depthTruncated: sub.depthTruncated,
              trailingDanglingLabel: null,
            };
          }
        }
      } catch {
        // Not valid JSON; proceed with string redaction.
      }
    }
    const res = planRedaction(input, { leadingDangling, echoSet, allowEchoHarvest: true });
    mergeCounts(counts, res.counts);
    return {
      value: res.text,
      redacted: res.redacted,
      counts,
      depthTruncated: false,
      trailingDanglingLabel: res.trailingDanglingLabel,
    };
  }

  const matchesNumericEcho = (num) => {
    if (!echoSet || echoSet.size === 0 || !Number.isFinite(num)) return false;
    const text = String(num);
    if (text.length < 6) return false;
    return echoSet.hasDigest(echoSet.digestOf(text));
  };

  if (typeof input === "number") {
    if (matchesNumericEcho(input)) {
      counts.echo = (counts.echo || 0) + 1;
      return {
        value: "[REDACTED:echo]",
        redacted: true,
        counts,
        depthTruncated: false,
        trailingDanglingLabel: null,
      };
    }
    return {
      value: input,
      redacted: false,
      counts,
      depthTruncated: false,
      trailingDanglingLabel: null,
    };
  }

  if (input === null || input === undefined || typeof input !== "object") {
    return {
      value: input,
      redacted: false,
      counts,
      depthTruncated: false,
      trailingDanglingLabel: null,
    };
  }

  const rootHolder = { root: null };
  const stack = [
    {
      source: input,
      target: rootHolder,
      targetKey: "root",
      depth: 0,
      forceRedactPrimitives: false,
      schemaPropertySensitive: false,
      suppressSchemaVocab: false,
      insidePropertiesMap: false,
    },
  ];

  while (stack.length > 0) {
    const frame = stack.pop();
    const {
      source,
      target,
      targetKey,
      depth,
      forceRedactPrimitives,
      schemaPropertySensitive,
      suppressSchemaVocab,
      insidePropertiesMap,
    } = frame;

    nodesVisited += 1;
    if (depth > maxDepth || nodesVisited > maxNodes) {
      depthTruncated = true;
      counts.depth_limit = (counts.depth_limit || 0) + 1;
      target[targetKey] = "<OMITTED:depth_limit_exceeded>";
      continue;
    }

    if (Array.isArray(source)) {
      const outArr = [];
      target[targetKey] = outArr;
      const childFrames = [];
      let prevWasArgvSecretFlag = false;
      // Scan left-to-right so earlier elements harvest echoes for later primitives;
      // charge each member against maxNodes before scanning or allocating child frames.
      for (let i = 0; i < source.length; i += 1) {
        nodesVisited += 1;
        if (nodesVisited > maxNodes) {
          depthTruncated = true;
          counts.depth_limit = (counts.depth_limit || 0) + 1;
          outArr.push("<OMITTED:node_limit_exceeded>");
          break;
        }
        const elem = source[i];
        if (elem === null || elem === undefined || typeof elem === "boolean") {
          outArr.push(elem);
          prevWasArgvSecretFlag = false;
        } else if (typeof elem === "number") {
          if (forceRedactPrimitives || prevWasArgvSecretFlag) {
            outArr.push(redactPrimitiveAsKeySecret(elem, suppressSchemaVocab));
          } else if (matchesNumericEcho(elem)) {
            counts.echo = (counts.echo || 0) + 1;
            outArr.push("[REDACTED:echo]");
          } else {
            outArr.push(elem);
          }
          prevWasArgvSecretFlag = false;
        } else if (typeof elem === "string") {
          const trimmedElem = elem.trim();
          if (
            prevWasArgvSecretFlag &&
            trimmedElem &&
            !trimmedElem.startsWith("-") &&
            !kRedactedPlaceholderPattern.test(trimmedElem) &&
            !isStoplistCandidate(trimmedElem, { suppressSchemaVocab })
          ) {
            counts.labeled = (counts.labeled || 0) + 1;
            if (echoSet) {
              echoSet.harvest(trimmedElem, { isLabeledOrVendor: true, suppressSchemaVocab });
            }
            outArr.push("[REDACTED:labeled]");
            prevWasArgvSecretFlag = false;
          } else if (forceRedactPrimitives) {
            outArr.push(redactPrimitiveAsKeySecret(elem, suppressSchemaVocab));
            prevWasArgvSecretFlag = false;
          } else {
            const res = planRedaction(elem, {
              echoSet,
              allowEchoHarvest: true,
              suppressSchemaVocab,
            });
            mergeCounts(counts, res.counts);
            outArr.push(res.text);
            prevWasArgvSecretFlag = kArgvSecretFlagPattern.test(trimmedElem);
          }
        } else if (typeof elem === "object") {
          outArr.push(null);
          childFrames.push({
            source: elem,
            target: outArr,
            targetKey: outArr.length - 1,
            depth: depth + 1,
            forceRedactPrimitives,
            schemaPropertySensitive,
            suppressSchemaVocab,
            insidePropertiesMap: false,
          });
          prevWasArgvSecretFlag = false;
        } else {
          outArr.push(String(elem));
          prevWasArgvSecretFlag = false;
        }
      }
      for (let c = childFrames.length - 1; c >= 0; c -= 1) {
        stack.push(childFrames[c]);
      }
      continue;
    }

    if (Buffer.isBuffer(source) || source instanceof Uint8Array) {
      target[targetKey] = "<OMITTED:binary_bytes:" + source.byteLength + ">";
      continue;
    }

    const outObj = {};
    target[targetKey] = outObj;
    const isSchema = isJsonSchemaObject(source);
    const childSuppressVocab = suppressSchemaVocab || isSchema;
    const entries = Object.entries(source);
    const childFrames = [];
    const envPairKeyName =
      typeof source.key === "string" && Object.hasOwn(source, "value")
        ? source.key
        : entries.length <= 4 && typeof source.name === "string" && Object.hasOwn(source, "value")
          ? source.name
          : null;
    const envPairValueSensitive = Boolean(envPairKeyName && isSensitiveEnvPairKey(envPairKeyName));

    const sanitizeObjectKey = (rawKey) => {
      if (rawKey.length < 10 && !/[:=?@/]/.test(rawKey) && (!echoSet || echoSet.size === 0)) {
        return rawKey;
      }
      const keyRes = planRedaction(rawKey, {
        echoSet,
        allowEchoHarvest: true,
        suppressSchemaVocab: childSuppressVocab,
      });
      if (!keyRes.redacted) return rawKey;
      mergeCounts(counts, keyRes.counts);
      let candidate = keyRes.text;
      if (candidate === "__proto__" || candidate === "constructor" || candidate === "prototype") {
        candidate = "[REDACTED:key]";
      }
      if (!Object.hasOwn(outObj, candidate)) return candidate;
      let suffix = 2;
      while (Object.hasOwn(outObj, candidate + "#" + suffix)) suffix += 1;
      return candidate + "#" + suffix;
    };

    // Preserve exact original key order while pushing child frames in reverse onto DFS stack.
    for (let i = 0; i < entries.length; i += 1) {
      nodesVisited += 1;
      if (nodesVisited > maxNodes) {
        depthTruncated = true;
        counts.depth_limit = (counts.depth_limit || 0) + 1;
        outObj["__omitted__"] = "<OMITTED:node_limit_exceeded>";
        break;
      }
      const [key, val] = entries[i];
      if (key === "__proto__" || key === "constructor" || key === "prototype") {
        continue;
      }
      const outKey = sanitizeObjectKey(key);

      if (insidePropertiesMap && isPlainObject(val)) {
        outObj[outKey] = null;
        childFrames.push({
          source: val,
          target: outObj,
          targetKey: outKey,
          depth: depth + 1,
          forceRedactPrimitives: false,
          schemaPropertySensitive: isSensitiveTraceKey(key),
          suppressSchemaVocab: true,
          insidePropertiesMap: false,
        });
        continue;
      }

      if (isSchema && key === "properties" && isPlainObject(val)) {
        outObj[outKey] = null;
        childFrames.push({
          source: val,
          target: outObj,
          targetKey: outKey,
          depth: depth + 1,
          forceRedactPrimitives: false,
          schemaPropertySensitive: false,
          suppressSchemaVocab: true,
          insidePropertiesMap: true,
        });
        continue;
      }

      if (isSchema && (key === "default" || key === "example" || key === "const")) {
        if (schemaPropertySensitive && (typeof val === "string" || typeof val === "number")) {
          outObj[outKey] = redactPrimitiveAsKeySecret(val, true);
        } else if (typeof val === "number" && matchesNumericEcho(val)) {
          counts.echo = (counts.echo || 0) + 1;
          outObj[outKey] = "[REDACTED:echo]";
        } else if (typeof val === "string") {
          const res = planRedaction(val, {
            echoSet,
            allowEchoHarvest: true,
            suppressSchemaVocab: true,
            projectedKey: key,
          });
          mergeCounts(counts, res.counts);
          outObj[outKey] = res.text;
        } else if (val && typeof val === "object") {
          outObj[outKey] = null;
          childFrames.push({
            source: val,
            target: outObj,
            targetKey: outKey,
            depth: depth + 1,
            forceRedactPrimitives: schemaPropertySensitive,
            schemaPropertySensitive,
            suppressSchemaVocab: true,
            insidePropertiesMap: false,
          });
        } else {
          outObj[outKey] = val;
        }
        continue;
      }

      if (isSchema && (key === "examples" || key === "enum") && Array.isArray(val)) {
        outObj[outKey] = null;
        childFrames.push({
          source: val,
          target: outObj,
          targetKey: outKey,
          depth: depth + 1,
          forceRedactPrimitives: schemaPropertySensitive,
          schemaPropertySensitive,
          suppressSchemaVocab: true,
          insidePropertiesMap: false,
        });
        continue;
      }

      if (isSchema && key === "type" && typeof val === "string" && kSchemaTypeWords.has(val)) {
        outObj[outKey] = val;
        continue;
      }

      const keySensitive = isSensitiveTraceKey(key) || (key === "value" && envPairValueSensitive);

      if (val === null || val === undefined || typeof val === "boolean") {
        outObj[outKey] = val;
        continue;
      }

      if (typeof val === "number") {
        if (keySensitive || (forceRedactPrimitives && !isExclusionOnlyKey(key, { isNumber: true }))) {
          outObj[outKey] = redactPrimitiveAsKeySecret(val, childSuppressVocab);
        } else if (matchesNumericEcho(val)) {
          counts.echo = (counts.echo || 0) + 1;
          outObj[outKey] = "[REDACTED:echo]";
        } else {
          outObj[outKey] = val;
        }
        continue;
      }

      if (typeof val === "string") {
        if (keySensitive || (forceRedactPrimitives && !isExclusionOnlyKey(key, { isNumber: false }))) {
          outObj[outKey] = redactPrimitiveAsKeySecret(val, childSuppressVocab);
        } else {
          // If the string is JSON-encoded object/array, walk its structured keys too.
          const trimmed = val.trim();
          let handledAsJson = false;
          if (
            trimmed.length >= 2 &&
            ((trimmed[0] === "{" && trimmed[trimmed.length - 1] === "}") ||
              (trimmed[0] === "[" && trimmed[trimmed.length - 1] === "]"))
          ) {
            try {
              const parsedJson = JSON.parse(trimmed);
              if (parsedJson && typeof parsedJson === "object") {
                const sub = redactStructuredValue(parsedJson, {
                  echoSet,
                  leadingDangling: null,
                  maxDepth: Math.max(0, maxDepth - depth - 1),
                  maxNodes: Math.max(1, maxNodes - nodesVisited),
                });
                nodesVisited += sub.nodesVisited || 0;
                if (sub.redacted || sub.depthTruncated) {
                  mergeCounts(counts, sub.counts);
                  if (sub.depthTruncated) depthTruncated = true;
                  outObj[outKey] = JSON.stringify(sub.value);
                  handledAsJson = true;
                }
              }
            } catch {
              // Not valid JSON; fall through to standard dual-pass string scan.
            }
          }
          if (!handledAsJson) {
            const res = planRedaction(val, {
              echoSet,
              allowEchoHarvest: true,
              suppressSchemaVocab: childSuppressVocab,
              projectedKey: key,
            });
            mergeCounts(counts, res.counts);
            outObj[outKey] = res.text;
          }
        }
        continue;
      }

      if (typeof val === "object") {
        outObj[outKey] = null;
        if (keySensitive && isJsonSchemaObject(val)) {
          childFrames.push({
            source: val,
            target: outObj,
            targetKey: outKey,
            depth: depth + 1,
            forceRedactPrimitives: false,
            schemaPropertySensitive: true,
            suppressSchemaVocab: true,
            insidePropertiesMap: false,
          });
        } else {
          childFrames.push({
            source: val,
            target: outObj,
            targetKey: outKey,
            depth: depth + 1,
            forceRedactPrimitives: forceRedactPrimitives || keySensitive,
            schemaPropertySensitive: schemaPropertySensitive || keySensitive,
            suppressSchemaVocab: childSuppressVocab,
            insidePropertiesMap: false,
          });
        }
      }
    }

    for (let c = childFrames.length - 1; c >= 0; c -= 1) {
      stack.push(childFrames[c]);
    }
  }

  return {
    value: rootHolder.root,
    redacted: Object.keys(counts).length > 0,
    counts,
    depthTruncated,
    nodesVisited,
    trailingDanglingLabel,
  };
};

const truncateUtf8String = (text, maxBytes) => {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return { text, truncated: false };
  // Back off from UTF-8 continuation bytes so we never split a multi-byte char.
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return {
    text: buf.subarray(0, end).toString("utf8") + "\n[TRUNCATED:max_block_bytes]",
    truncated: true,
  };
};

const applyBlockSizeCap = (event, maxBytes = kTraceBlockMaxBytes) => {
  let truncated = event.truncated === true;
  const out = { ...event };

  if (typeof out.text === "string" && Buffer.byteLength(out.text, "utf8") > maxBytes) {
    const res = truncateUtf8String(out.text, maxBytes);
    out.text = res.text;
    truncated = truncated || res.truncated;
  }

  for (const field of ["tool_input", "tool_output", "compaction"]) {
    if (out[field] == null) continue;
    const serialized = typeof out[field] === "string" ? out[field] : JSON.stringify(out[field]);
    if (Buffer.byteLength(serialized, "utf8") > maxBytes) {
      const res = truncateUtf8String(serialized, maxBytes);
      out[field] = { _truncated: true, preview: res.text, original_bytes: Buffer.byteLength(serialized, "utf8") };
      truncated = true;
    }
  }

  if (out.runtime_event && out.runtime_event.payload != null) {
    const serialized =
      typeof out.runtime_event.payload === "string"
        ? out.runtime_event.payload
        : JSON.stringify(out.runtime_event.payload);
    if (Buffer.byteLength(serialized, "utf8") > maxBytes) {
      const res = truncateUtf8String(serialized, maxBytes);
      out.runtime_event = {
        ...out.runtime_event,
        payload: { _truncated: true, preview: res.text, original_bytes: Buffer.byteLength(serialized, "utf8") },
      };
      truncated = true;
    }
  }

  out.truncated = truncated;
  return out;
};

const kLeakCheckPatterns = [
  ...kVendorPatterns.map((p) => p.pattern),
  /\b(?:Bearer|Basic)\s+(?!\[REDACTED:[a-z_]+\]|\*\*\*)[A-Za-z0-9._~+\/=-]{8,}/i,
  /\b[a-z][a-z0-9+.-]{0,31}:\/\/(?!\[REDACTED:[a-z_]+\]@|\*\*\*@)[^/\s@"']+?:[^/\s@"']+@/i,
  /[?&](?:sig|signature|token|bootstrapToken|key|apikey|api_key|access_token|refresh_token|password|passwd|pwd|secret|client_secret|X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token|X-Goog-Signature)=(?!\[REDACTED:[a-z_]+\]|\*\*\*)[^&\s"'<>#;]+/i,
];

const extractContentPayloadForEchoCheck = (frame) => {
  if (!frame || typeof frame !== "object") return null;
  if (frame.type === "event" && frame.event && typeof frame.event === "object") {
    const ev = frame.event;
    return JSON.stringify({
      text: ev.text ?? null,
      tool_input: ev.tool_input ?? null,
      tool_output: ev.tool_output ?? null,
      tool_name: ev.tool_name ?? null,
      tool_call_id: ev.tool_call_id ?? null,
      model: ev.model ?? null,
      model_provider: ev.model_provider ?? null,
      ["scope_key"]: ev.scope_key ?? null,
      opaque_reason: ev.opaque_reason ?? null,
      compaction: ev.compaction ?? null,
      runtime_payload: ev.runtime_event?.payload ?? null,
      gap_detail: ev.gap?.detail ?? null,
    });
  }
  if (frame.type === "session_meta") {
    return JSON.stringify({
      display_name: frame.display_name ?? null,
      ["scope_key"]: frame.scope_key ?? null,
      account_id: frame.account_id ?? null,
      primary_conversation_id: frame.primary_conversation_id ?? null,
      ["parent_session_key"]: frame.parent_session_key ?? null,
      model: frame.model ?? null,
      model_provider: frame.model_provider ?? null,
    });
  }
  if (frame.type === "producer_error") {
    return JSON.stringify({
      message: frame.message ?? null,
    });
  }
  return "";
};

const collectStringsFromValue = (val, out) => {
  if (val === null || val === undefined) return;
  if (typeof val === "string") {
    if (val.length > 0) out.push(val);
    return;
  }
  if (typeof val !== "object") return;
  const stack = [val];
  let visited = 0;
  while (stack.length > 0 && visited < 50000) {
    const cur = stack.pop();
    visited += 1;
    if (Array.isArray(cur)) {
      for (let i = 0; i < cur.length; i += 1) {
        const el = cur[i];
        if (typeof el === "string") {
          if (el.length > 0) out.push(el);
        } else if (el && typeof el === "object") {
          stack.push(el);
        }
      }
    } else {
      for (const [k, v] of Object.entries(cur)) {
        if (k.length > 0) out.push(k);
        if (typeof v === "string") {
          if (v.length > 0) out.push(v);
        } else if (v && typeof v === "object") {
          stack.push(v);
        }
      }
    }
  }
};

const extractContentStringsForLeakCheck = (frame) => {
  if (!frame || typeof frame !== "object") return null;
  const out = [];
  if (frame.type === "event" && frame.event && typeof frame.event === "object") {
    const ev = frame.event;
    collectStringsFromValue(ev.text, out);
    collectStringsFromValue(ev.tool_input, out);
    collectStringsFromValue(ev.tool_output, out);
    collectStringsFromValue(ev.tool_name, out);
    collectStringsFromValue(ev.opaque_reason, out);
    collectStringsFromValue(ev.compaction, out);
    collectStringsFromValue(ev.runtime_event?.payload, out);
    collectStringsFromValue(ev.gap?.detail, out);
    return out;
  }
  if (frame.type === "session_meta") {
    collectStringsFromValue(frame.display_name, out);
    return out;
  }
  if (frame.type === "producer_error") {
    collectStringsFromValue(frame.message, out);
    return out;
  }
  return out;
};

const assertNoLeakedSecrets = (serializedLine, { echoSet = null, frame = null } = {}) => {
  if (typeof serializedLine !== "string") {
    throw new TraceRedactionError("Serialized frame must be a string.");
  }
  if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(serializedLine)) {
    throw new TraceRedactionError("Post-serialization leak assertion caught PEM private key.");
  }
  const scanTargets = frame ? extractContentStringsForLeakCheck(frame) : [serializedLine];
  for (const target of scanTargets) {
    for (const re of kLeakCheckPatterns) {
      re.lastIndex = 0;
      if (re.test(target)) {
        throw new TraceRedactionError("Post-serialization leak assertion caught secret shape.");
      }
    }
    if (
      /\/rescue\/(?!\[REDACTED:[a-z_]+\]|\*\*\*)[A-Za-z0-9_.~-]{12,}/i.test(target) ||
      redactCapabilityUrls(target) !== target
    ) {
      throw new TraceRedactionError("Post-serialization leak assertion caught capability URL token.");
    }
  }
  if (echoSet && echoSet.ephemeralPlaintexts && echoSet.ephemeralPlaintexts.size > 0) {
    const echoTarget = frame ? extractContentPayloadForEchoCheck(frame) : serializedLine;
    if (echoTarget) {
      for (const plain of echoSet.ephemeralPlaintexts) {
        if (plain.length < 6) continue;
        if (plain.length >= 12) {
          if (echoTarget.includes(plain)) {
            throw new TraceRedactionError("Post-serialization leak assertion caught harvested secret echo.");
          }
        } else {
          const escaped = plain.replace(/[.*+?^$()|[\]\\{}]/g, "\\$&");
          const boundaryRe = new RegExp("(?<![A-Za-z0-9_])" + escaped + "(?![A-Za-z0-9_])");
          if (boundaryRe.test(echoTarget)) {
            throw new TraceRedactionError("Post-serialization leak assertion caught harvested secret echo.");
          }
        }
      }
    }
  }
};

module.exports = {
  TraceRedactionError,
  EchoSet,
  shannonEntropy,
  planRedaction,
  redactStructuredValue,
  applyBlockSizeCap,
  assertNoLeakedSecrets,
};
