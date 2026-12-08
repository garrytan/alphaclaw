"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { timingSafeStringEqual } = require("../utils/timing-safe");
const {
  kEchoKeyIdDomain,
  kEchoDigestDomain,
  kBlockHmacDomain,
  kEnvelopeHmacDomain,
  kFallbackIdDomain,
  kMinEchoKeyBytes,
  kEchoHmacKeyPathEnv,
} = require("./constants");

class TraceEchoKeyError extends Error {
  constructor(message, code = "trace_echo_key_mismatch") {
    super(message);
    this.name = "TraceEchoKeyError";
    this.code = code;
  }
}

const deriveEchoHmacKeyId = (keyBuffer) =>
  crypto
    .createHash("sha256")
    .update(kEchoKeyIdDomain, "utf8")
    .update(keyBuffer)
    .digest("hex")
    .slice(0, 16);

const normalizeKeyBytes = (rawBuffer) => {
  if (!Buffer.isBuffer(rawBuffer) || rawBuffer.length === 0) {
    throw new TraceEchoKeyError("Echo HMAC key file is empty.");
  }
  let end = rawBuffer.length;
  while (end > 0 && (rawBuffer[end - 1] === 0x0a || rawBuffer[end - 1] === 0x0d)) {
    end -= 1;
  }
  const trimmed = rawBuffer.subarray(0, end);
  let isAsciiPrintable = trimmed.length > 0;
  for (let i = 0; i < trimmed.length; i += 1) {
    const b = trimmed[i];
    if (b < 0x20 || b > 0x7e) {
      isAsciiPrintable = false;
      break;
    }
  }
  const effective = isAsciiPrintable ? trimmed : rawBuffer;
  if (effective.length < kMinEchoKeyBytes) {
    throw new TraceEchoKeyError(
      "Echo HMAC key file must contain at least " + kMinEchoKeyBytes + " bytes.",
    );
  }
  return Buffer.from(effective);
};

const kProtectedKeyFileBasename = /^\.(?:echo-hmac-key|trace-key)(?:\..+)?$/i;

const assertKeyPathSafeForStateDir = ({ resolvedKeyPath, openclawStateDir, fsModule = fs }) => {
  if (!openclawStateDir) return;
  let stateRoot = path.resolve(openclawStateDir);
  try {
    stateRoot = fsModule.realpathSync(stateRoot);
  } catch {
    // Keep lexical stateDir when it does not exist yet.
  }
  let candidate = path.resolve(resolvedKeyPath);
  try {
    const parentReal = fsModule.realpathSync(path.dirname(candidate));
    candidate = path.join(parentReal, path.basename(candidate));
  } catch {
    // Keep lexical parent when parent cannot be resolved yet.
  }
  const rel = path.relative(stateRoot, candidate);
  if (!rel || rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {
    return;
  }
  const segments = rel.split(path.sep).filter(Boolean);
  const basename = segments[segments.length - 1] || "";
  const dirSegments = segments.slice(0, -1);
  const inRootAlphaclaw = dirSegments.length > 0 && dirSegments[0].toLowerCase() === ".alphaclaw";
  const inTraceState = dirSegments.some((seg) => seg.toLowerCase() === "trace-state");
  if (inRootAlphaclaw || inTraceState || kProtectedKeyFileBasename.test(basename)) {
    return;
  }
  throw new TraceEchoKeyError(
    "Echo HMAC key file inside the OpenClaw state directory must reside under root .alphaclaw/, trace-state/, or use a .echo-hmac-key / .trace-key filename.",
  );
};

const loadEchoHmacKeyFile = ({
  keyFilePath = null,
  openclawStateDir = null,
  env = process.env,
  fsModule = fs,
  skipModeCheck = false,
} = {}) => {
  const chosenPath = String(
    keyFilePath || env?.[kEchoHmacKeyPathEnv] || "",
  ).trim();
  if (!chosenPath) {
    throw new TraceEchoKeyError(
      "Echo HMAC key file is required (--echo-hmac-key-file or " + kEchoHmacKeyPathEnv + ").",
    );
  }
  const resolved = path.resolve(chosenPath);
  assertKeyPathSafeForStateDir({ resolvedKeyPath: resolved, openclawStateDir, fsModule });
  let raw;
  if (
    typeof fsModule.openSync === "function" &&
    typeof fsModule.fstatSync === "function" &&
    typeof fsModule.readSync === "function" &&
    typeof fsModule.closeSync === "function"
  ) {
    const openFlags =
      (fs.constants?.O_RDONLY ?? 0) |
      (process.platform !== "win32" && typeof fs.constants?.O_NOFOLLOW === "number"
        ? fs.constants.O_NOFOLLOW
        : 0) |
      (process.platform !== "win32" && typeof fs.constants?.O_NONBLOCK === "number"
        ? fs.constants.O_NONBLOCK
        : 0);
    let fd;
    try {
      fd = fsModule.openSync(resolved, openFlags);
    } catch (err) {
      if (err && err.code === "ELOOP") {
        throw new TraceEchoKeyError("Echo HMAC key file must not be a symbolic link.");
      }
      throw new TraceEchoKeyError("Echo HMAC key file is missing or unreadable.");
    }
    try {
      const fstat = fsModule.fstatSync(fd);
      if (!fstat.isFile()) {
        throw new TraceEchoKeyError("Echo HMAC key path must be a regular file.");
      }
      if (!skipModeCheck && process.platform !== "win32") {
        const permBits = fstat.mode & 0o777;
        if ((permBits & 0o077) !== 0) {
          throw new TraceEchoKeyError(
            "Echo HMAC key file permissions must be 0600 or stricter (got 0" + permBits.toString(8) + ").",
          );
        }
      }
      if (fstat.size > 4096) {
        throw new TraceEchoKeyError("Echo HMAC key file exceeds maximum size (4096 bytes).");
      }
      const chunks = [];
      let total = 0;
      const buf = Buffer.allocUnsafe(4097);
      while (true) {
        const n = fsModule.readSync(fd, buf, 0, Math.min(buf.length, 4097 - total), null);
        if (n <= 0) break;
        total += n;
        if (total > 4096) {
          throw new TraceEchoKeyError("Echo HMAC key file exceeds maximum size (4096 bytes).");
        }
        chunks.push(Buffer.from(buf.subarray(0, n)));
      }
      raw = Buffer.concat(chunks, total);
    } finally {
      try {
        fsModule.closeSync(fd);
      } catch {}
    }
  } else {
    let lstat;
    try {
      lstat = fsModule.lstatSync(resolved);
    } catch {
      throw new TraceEchoKeyError("Echo HMAC key file is missing or unreadable.");
    }
    if (lstat.isSymbolicLink()) {
      throw new TraceEchoKeyError("Echo HMAC key file must not be a symbolic link.");
    }
    if (!lstat.isFile()) {
      throw new TraceEchoKeyError("Echo HMAC key path must be a regular file.");
    }
    if (!skipModeCheck && process.platform !== "win32") {
      const permBits = lstat.mode & 0o777;
      if ((permBits & 0o077) !== 0) {
        throw new TraceEchoKeyError(
          "Echo HMAC key file permissions must be 0600 or stricter (got 0" + permBits.toString(8) + ").",
        );
      }
    }
    if (lstat.size > 4096) {
      throw new TraceEchoKeyError("Echo HMAC key file exceeds maximum size (4096 bytes).");
    }
    try {
      raw = fsModule.readFileSync(resolved);
    } catch {
      throw new TraceEchoKeyError("Echo HMAC key file could not be read.");
    }
  }
  const keyBytes = normalizeKeyBytes(raw);
  const keyId = deriveEchoHmacKeyId(keyBytes);
  return Object.freeze({
    keyBytes,
    keyId,
    filePath: resolved,
  });
};

const verifyEchoKeyIdMatch = (presentedKeyId, expectedKeyId) =>
  timingSafeStringEqual(presentedKeyId, expectedKeyId);

const computeHmacHex = (keyBytes, domain, text) =>
  crypto
    .createHmac("sha256", keyBytes)
    .update(domain, "utf8")
    .update(String(text ?? ""), "utf8")
    .digest("hex");

const computeContentHmac16 = (keyBytes, canonicalRawBlock) =>
  computeHmacHex(keyBytes, kBlockHmacDomain, canonicalRawBlock).slice(0, 16);

const computeEnvelopeHmac16 = (keyBytes, canonicalRawEnvelope) =>
  computeHmacHex(keyBytes, kEnvelopeHmacDomain, canonicalRawEnvelope).slice(0, 16);

const computeEchoDigest = (keyBytes, candidate) =>
  computeHmacHex(keyBytes, kEchoDigestDomain, candidate).slice(0, 32);

const computeFallbackEnvelopeId = (keyBytes, canonicalTuple) =>
  "fb_" + computeHmacHex(keyBytes, kFallbackIdDomain, canonicalTuple).slice(0, 16);

module.exports = {
  TraceEchoKeyError,
  deriveEchoHmacKeyId,
  loadEchoHmacKeyFile,
  verifyEchoKeyIdMatch,
  computeContentHmac16,
  computeEnvelopeHmac16,
  computeEchoDigest,
  computeFallbackEnvelopeId,
};
