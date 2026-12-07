const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { isNonArrayObject } = require("../utils/object");
const { writeFileAtomic } = require("../utils/safe-file");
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
// Strip ASCII control characters (except LF/TAB normalized to spaces) and
// Unicode bidi override/isolate characters that could spoof triage display.
const kControlAndBidiPattern =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200E\u200F\u061C\u202A-\u202E\u2066-\u2069]/g;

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
    .replace(/\r\n?|\n|\t/g, " ")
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

// Decision C1 default: hold bobochang.ask_dad.note.v1 strictly unprocessed as
// inert plain text for GHome Triage — zero cloud LLM invocations, zero gateway
// chat.send calls, and server-generated CSPRNG op_id for queue_id.
const holdAskDadNote = ({
  rawBody = null,
  childId,
  callerId = null,
  intent = kBobochangAskDadNoteIntent,
  payload = null,
  receivedAt = new Date().toISOString(),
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

  if (spoolPath) {
    const resolvedSpool = path.resolve(String(spoolPath));
    const spoolDir = path.dirname(resolvedSpool);
    if (!fsModule.existsSync(spoolDir)) {
      fsModule.mkdirSync(spoolDir, { recursive: true, mode: 0o700 });
    }
    let entries = [];
    if (fsModule.existsSync(resolvedSpool)) {
      const existingRaw = fsModule.readFileSync(resolvedSpool, "utf8").trim();
      if (existingRaw) {
        const parsed = JSON.parse(existingRaw);
        if (!Array.isArray(parsed)) {
          throw new BobochangNoteValidationError(
            "corrupt_spool",
            "held note spool must be a JSON array",
          );
        }
        entries = parsed;
      }
    }
    entries.push(triageCard);
    writeFileAtomic(resolvedSpool, JSON.stringify(entries, null, 2) + "\n", {
      fsModule,
      mode: 0o600,
    });
  }

  return {
    ok: true,
    held: true,
    status: "awaiting_parent",
    queue_id: queueId,
    op_id: opId,
    note_id: noteId,
    untrusted_external: true,
    processing_mode: "held_inert_c1",
    llm_invoked: false,
    triage_card: triageCard,
  };
};

module.exports = {
  BobochangNoteValidationError,
  sanitizeInertPlainText,
  parseBoundedAskDadBody,
  holdAskDadNote,
};
