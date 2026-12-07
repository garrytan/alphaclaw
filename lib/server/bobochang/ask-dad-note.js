const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { isNonArrayObject } = require("../utils/object");
const { writeFileAtomic, withFileLockSync } = require("../utils/safe-file");
const {
  kBobochangQueuePrefix,
  kBobochangAskDadNoteIntent,
  kBobochangMaxPayloadBytes,
  kBobochangNoteMinChars,
  kBobochangNoteMaxChars,
  kBobochangNoteIdPattern,
  kBobochangChildIdPattern,
} = require("./constants");

const kAllowedAskDadPayloadKeys = new Set(["note_id", "text"]);
const kMaxSpoolEntries = 1000;
// Strip ASCII control characters (except LF/TAB normalized to spaces) and
// Unicode bidi override/isolate characters that could spoof triage display.
const kControlAndBidiPattern =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B\u200E\u200F\u061C\u202A-\u202E\u2066-\u2069\uFEFF]/g;
const kUnsupportedDirFsyncCodes = new Set(["EISDIR", "EINVAL", "EBADF", "EPERM", "EROFS", "ENOSYS"]);

class BobochangNoteValidationError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "BobochangNoteValidationError";
    this.code = code;
  }
}

const sanitizeInertPlainText = (rawText) => {
  if (typeof rawText !== "string") {
    throw new BobochangNoteValidationError("invalid_text", "text must be a string");
  }
  if (
    rawText.length < kBobochangNoteMinChars ||
    rawText.length > kBobochangNoteMaxChars
  ) {
    throw new BobochangNoteValidationError(
      "invalid_text_length",
      `text must be between ${kBobochangNoteMinChars} and ${kBobochangNoteMaxChars} characters`,
    );
  }
  const cleaned = rawText
    .replace(kControlAndBidiPattern, "")
    .replace(/\r\n?|[\n\t\u2028\u2029]/g, " ")
    .replace(/ {2,}/g, " ")
    .trim();
  if (!cleaned) {
    throw new BobochangNoteValidationError(
      "empty_text",
      "text must contain visible plain-text characters",
    );
  }
  return cleaned.slice(0, kBobochangNoteMaxChars);
};

const parseBoundedAskDadBody = (rawBody) => {
  if (rawBody === undefined || rawBody === null) return null;
  const byteLength = Buffer.isBuffer(rawBody)
    ? rawBody.length
    : Buffer.byteLength(String(rawBody), "utf8");
  if (byteLength > kBobochangMaxPayloadBytes) {
    throw new BobochangNoteValidationError(
      "payload_too_large",
      `payload exceeds ${kBobochangMaxPayloadBytes} byte limit`,
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(
      Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : String(rawBody),
    );
  } catch {
    throw new BobochangNoteValidationError("invalid_json", "body is not valid JSON");
  }
  if (!isNonArrayObject(parsed)) {
    throw new BobochangNoteValidationError("invalid_payload", "body must be a JSON object");
  }
  return parsed;
};

const assertNotSymlink = (fsModule, targetPath, label) => {
  try {
    const stat = fsModule.lstatSync(targetPath);
    if (stat.isSymbolicLink()) {
      throw new BobochangNoteValidationError(
        "corrupt_spool",
        `Refusing symlinked ${label}: ${targetPath}`,
      );
    }
    return stat;
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    if (error instanceof BobochangNoteValidationError) throw error;
    throw new BobochangNoteValidationError(
      "corrupt_spool",
      `Unable to inspect ${label}: ${error?.message || error}`,
    );
  }
};

const parseExistingSpoolArray = (fsModule, resolvedSpool) => {
  const stat = assertNotSymlink(fsModule, resolvedSpool, "held note spool");
  if (!stat) return [];
  if (!stat.isFile()) {
    throw new BobochangNoteValidationError(
      "corrupt_spool",
      "held note spool must be a regular file",
    );
  }
  let raw;
  try {
    raw = fsModule.readFileSync(resolvedSpool, "utf8");
  } catch (error) {
    throw new BobochangNoteValidationError(
      "corrupt_spool",
      `Unable to read held note spool: ${error?.message || error}`,
    );
  }
  if (!raw.trim()) {
    throw new BobochangNoteValidationError(
      "corrupt_spool",
      "existing held note spool is empty or truncated; refusing to overwrite",
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new BobochangNoteValidationError(
      "corrupt_spool",
      `held note spool is not valid JSON: ${error?.message || error}`,
    );
  }
  if (!Array.isArray(parsed)) {
    throw new BobochangNoteValidationError(
      "corrupt_spool",
      "held note spool must be a JSON array",
    );
  }
  return parsed;
};

const persistToSpoolDir = ({ spoolDir, triageCard, fsModule }) => {
  const resolvedDir = path.resolve(String(spoolDir));
  const dirStat = assertNotSymlink(fsModule, resolvedDir, "held note spool directory");
  if (!dirStat) {
    fsModule.mkdirSync(resolvedDir, { recursive: true, mode: 0o700 });
  } else if (!dirStat.isDirectory()) {
    throw new BobochangNoteValidationError(
      "corrupt_spool",
      "held note spoolDir must be a directory",
    );
  }
  const lockAnchor = path.join(resolvedDir, ".spool-dir");
  return withFileLockSync(
    lockAnchor,
    () => {
      const existingFiles = fsModule
        .readdirSync(resolvedDir)
        .filter((name) => name.endsWith(".json"));
      if (existingFiles.length >= kMaxSpoolEntries) {
        throw new BobochangNoteValidationError(
          "spool_full",
          `held note spool reached maximum capacity (${kMaxSpoolEntries})`,
        );
      }
      const noteFile = path.join(resolvedDir, `bobochang-${triageCard.op_id}.json`);
      assertNotSymlink(fsModule, noteFile, "held note file");
      const serialized = JSON.stringify(triageCard, null, 2) + "\n";
      const tmpFile = path.join(
        resolvedDir,
        `.bobochang-${triageCard.op_id}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
      );
      // Write + fsync temp file, then atomically publish exclusively via linkSync
      // so readers never observe partial/empty files and crashes never corrupt notes.
      let fd = null;
      let dirFsyncError = null;
      try {
        fd = fsModule.openSync(tmpFile, "wx", 0o600);
        fsModule.writeFileSync(fd, serialized, "utf8");
        if (typeof fsModule.fsyncSync === "function") {
          fsModule.fsyncSync(fd);
        }
        fsModule.closeSync(fd);
        fd = null;
        fsModule.linkSync(tmpFile, noteFile);
        try {
          fsModule.unlinkSync(tmpFile);
        } catch {}
        if (
          typeof fsModule.openSync === "function" &&
          typeof fsModule.fsyncSync === "function"
        ) {
          let dirFd = null;
          try {
            dirFd = fsModule.openSync(resolvedDir, "r");
            fsModule.fsyncSync(dirFd);
          } catch (dirErr) {
            if (!kUnsupportedDirFsyncCodes.has(dirErr?.code)) {
              dirFsyncError = dirErr;
            }
          } finally {
            if (dirFd !== null) {
              try {
                fsModule.closeSync(dirFd);
              } catch {}
            }
          }
        }
      } catch (error) {
        if (fd !== null) {
          try {
            fsModule.closeSync(fd);
          } catch {}
        }
        try {
          fsModule.unlinkSync(tmpFile);
        } catch {}
        throw error;
      }
      return { path: noteFile, dirFsyncError };
    },
    { fsModule },
  );
};

const persistToSpoolFile = ({ spoolPath, triageCard, fsModule }) => {
  const resolvedSpool = path.resolve(String(spoolPath));
  const parentDir = path.dirname(resolvedSpool);
  const parentStat = assertNotSymlink(fsModule, parentDir, "held note spool directory");
  if (!parentStat) {
    fsModule.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  } else if (!parentStat.isDirectory()) {
    throw new BobochangNoteValidationError(
      "corrupt_spool",
      "held note spool parent path must be a directory",
    );
  }
  let dirFsyncError = null;
  withFileLockSync(
    resolvedSpool,
    () => {
      const entries = parseExistingSpoolArray(fsModule, resolvedSpool);
      if (entries.length >= kMaxSpoolEntries) {
        throw new BobochangNoteValidationError(
          "spool_full",
          `held note spool reached maximum capacity (${kMaxSpoolEntries})`,
        );
      }
      entries.push(triageCard);
      writeFileAtomic(resolvedSpool, JSON.stringify(entries, null, 2) + "\n", {
        fsModule,
        mode: 0o600,
      });
      if (
        typeof fsModule.openSync === "function" &&
        typeof fsModule.fsyncSync === "function"
      ) {
        let dirFd = null;
        try {
          dirFd = fsModule.openSync(parentDir, "r");
          fsModule.fsyncSync(dirFd);
        } catch (dirErr) {
          if (!kUnsupportedDirFsyncCodes.has(dirErr?.code)) {
            dirFsyncError = dirErr;
          }
        } finally {
          if (dirFd !== null) {
            try {
              fsModule.closeSync(dirFd);
            } catch {}
          }
        }
      }
    },
    { fsModule },
  );
  return { path: resolvedSpool, dirFsyncError };
};

const readHeldAskDadNotes = ({ spoolDir = null, spoolPath = null, fsModule = fs } = {}) => {
  if (spoolDir) {
    const resolvedDir = path.resolve(String(spoolDir));
    const dirStat = assertNotSymlink(fsModule, resolvedDir, "held note spool directory");
    if (!dirStat) return [];
    if (!dirStat.isDirectory()) {
      throw new BobochangNoteValidationError(
        "corrupt_spool",
        "held note spoolDir must be a directory",
      );
    }
    const files = fsModule
      .readdirSync(resolvedDir)
      .filter((name) => name.endsWith(".json"))
      .sort();
    return files.map((name) => {
      const fullPath = path.join(resolvedDir, name);
      const stat = assertNotSymlink(fsModule, fullPath, "held note file");
      if (!stat || !stat.isFile()) {
        throw new BobochangNoteValidationError(
          "corrupt_spool",
          `held note entry is not a regular file: ${name}`,
        );
      }
      const raw = fsModule.readFileSync(fullPath, "utf8");
      if (!raw.trim()) {
        throw new BobochangNoteValidationError(
          "corrupt_spool",
          `held note file is empty: ${name}`,
        );
      }
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch (error) {
        throw new BobochangNoteValidationError(
          "corrupt_spool",
          `held note file is not valid JSON (${name}): ${error?.message || error}`,
        );
      }
      if (!isNonArrayObject(parsed)) {
        throw new BobochangNoteValidationError(
          "corrupt_spool",
          `held note file must contain a JSON object: ${name}`,
        );
      }
      return parsed;
    });
  }
  if (spoolPath) {
    return parseExistingSpoolArray(fsModule, path.resolve(String(spoolPath)));
  }
  throw new BobochangNoteValidationError(
    "spool_required",
    "spoolDir or spoolPath is required to read held ask_dad notes",
  );
};

// Decision C1 default: hold bobochang.ask_dad.note.v1 strictly unprocessed as
// inert plain text for GHome Triage — zero cloud LLM invocations, zero gateway
// chat.send calls, server-generated CSPRNG op_id for queue_id, and mandatory
// durable persistence before returning a held receipt.
const holdAskDadNote = ({
  rawBody = null,
  childId,
  callerId = null,
  intent = kBobochangAskDadNoteIntent,
  payload = null,
  receivedAt = new Date().toISOString(),
  spoolDir = null,
  spoolPath = null,
  fsModule = fs,
  generateOpId = () => crypto.randomBytes(12).toString("hex"),
} = {}) => {
  if (typeof childId !== "string" || !kBobochangChildIdPattern.test(childId)) {
    throw new BobochangNoteValidationError(
      "invalid_child_id",
      "token-derived childId is required",
    );
  }
  if (!spoolDir && !spoolPath) {
    throw new BobochangNoteValidationError(
      "spool_required",
      "A durable spoolDir or spoolPath is required before returning a held ask_dad note receipt",
    );
  }
  let resolvedIntent = intent;
  let resolvedPayload = payload;
  if (rawBody !== null) {
    const parsed = parseBoundedAskDadBody(rawBody);
    if (parsed.intent !== undefined) resolvedIntent = parsed.intent;
    resolvedPayload =
      parsed.payload !== undefined ? parsed.payload : parsed;
  } else if (resolvedPayload !== null) {
    const serializedBytes = Buffer.byteLength(
      JSON.stringify(resolvedPayload),
      "utf8",
    );
    if (serializedBytes > kBobochangMaxPayloadBytes) {
      throw new BobochangNoteValidationError(
        "payload_too_large",
        `payload exceeds ${kBobochangMaxPayloadBytes} byte limit`,
      );
    }
  }

  if (resolvedIntent !== kBobochangAskDadNoteIntent) {
    throw new BobochangNoteValidationError(
      "unsupported_intent",
      `expected intent ${kBobochangAskDadNoteIntent}`,
    );
  }
  if (!isNonArrayObject(resolvedPayload)) {
    throw new BobochangNoteValidationError(
      "invalid_payload",
      "payload must be a plain object",
    );
  }
  const extraKeys = Object.keys(resolvedPayload).filter(
    (key) => !kAllowedAskDadPayloadKeys.has(key),
  );
  if (extraKeys.length > 0) {
    throw new BobochangNoteValidationError(
      "additional_properties_forbidden",
      `unexpected payload fields: ${extraKeys.slice(0, 5).join(", ")}`,
    );
  }
  const noteId = resolvedPayload.note_id;
  if (typeof noteId !== "string" || !kBobochangNoteIdPattern.test(noteId)) {
    throw new BobochangNoteValidationError(
      "invalid_note_id",
      "note_id must be 8..128 alphanumeric, underscore, or hyphen characters",
    );
  }
  const inertText = sanitizeInertPlainText(resolvedPayload.text);

  const opId = String(generateOpId() || "").trim();
  if (!/^[a-f0-9]{16,64}$/.test(opId)) {
    throw new BobochangNoteValidationError(
      "invalid_op_id",
      "server-generated op_id must be lowercase hex",
    );
  }
  const queueId = `${kBobochangQueuePrefix}${opId}`;
  const timestamp = String(receivedAt || new Date().toISOString());

  const triageCard = Object.freeze({
    queue_id: queueId,
    op_id: opId,
    kind: "binary_decision",
    intent: kBobochangAskDadNoteIntent,
    untrusted_external: true,
    child_id: childId,
    ...(callerId ? { caller_id: String(callerId) } : {}),
    note_id: noteId,
    text: inertText,
    received_at: timestamp,
    decision: null,
    status: "awaiting_parent",
    processing_mode: "held_inert_c1",
    llm_invoked: false,
  });

  const dirWrite = spoolDir
    ? persistToSpoolDir({ spoolDir, triageCard, fsModule })
    : persistToSpoolFile({ spoolPath, triageCard, fsModule });
  const persistedPath = dirWrite.path;

  if (dirWrite.dirFsyncError) {
    return {
      ok: false,
      held: false,
      durable: false,
      published: true,
      status: "durability_unverified",
      error: "directory_fsync_failed",
      detail: String(
        dirWrite.dirFsyncError?.code ||
          dirWrite.dirFsyncError?.message ||
          dirWrite.dirFsyncError,
      ),
      queue_id: queueId,
      op_id: opId,
      note_id: noteId,
      persisted_path: persistedPath,
      untrusted_external: true,
      processing_mode: "held_inert_c1",
      llm_invoked: false,
      triage_card: triageCard,
    };
  }

  return {
    ok: true,
    held: true,
    durable: true,
    published: true,
    status: "awaiting_parent",
    queue_id: queueId,
    op_id: opId,
    note_id: noteId,
    persisted_path: persistedPath,
    untrusted_external: true,
    processing_mode: "held_inert_c1",
    llm_invoked: false,
    triage_card: triageCard,
  };
};

module.exports = {
  kMaxSpoolEntries,
  BobochangNoteValidationError,
  sanitizeInertPlainText,
  parseBoundedAskDadBody,
  readHeldAskDadNotes,
  holdAskDadNote,
};
