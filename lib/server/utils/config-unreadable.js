// Fail-closed config refusals, one vocabulary (fix wave PR 7).
//
// Every state-file reader that feeds a write path throws an error carrying one
// of these codes when the file EXISTS but cannot be parsed; the write helpers
// refuse rather than rebuild the file from `{}`. Routes translate any of them
// into the same envelope the UI already renders for openclaw.json refusals:
//   { ok:false, error, code:"config_unreadable", hint, file }
// and the doctor's `det:config-unreadable:<file>` card explains the recovery
// without ever parsing the broken file itself.
const path = require("path");

const kConfigUnreadableCodes = Object.freeze(
  new Set([
    "OPENCLAW_CONFIG_UNREADABLE",
    "ALPHACLAW_CONFIG_UNREADABLE",
    "GOOGLE_STATE_UNREADABLE",
    "GOG_CONFIG_UNREADABLE",
    "EXEC_APPROVALS_UNREADABLE",
    "TOPIC_REGISTRY_UNREADABLE",
    "SYNC_CRON_CONFIG_UNREADABLE",
    "AUTH_STORE_UNREADABLE",
    "MANAGED_UPDATE_ATTEMPT_UNREADABLE",
    "ENV_FILE_UNREADABLE",
    "RESTART_INTENT_UNREADABLE",
  ]),
);

const isConfigUnreadableError = (error) =>
  Boolean(error && typeof error === "object" && kConfigUnreadableCodes.has(error.code));

const kConfigUnreadableHint =
  "AlphaClaw will not rewrite a config file it cannot parse. Fix the JSON by hand or restore a backup (a .bak sibling if one exists), then retry. Nothing was changed.";

const kDefaultFileByCode = Object.freeze({
  OPENCLAW_CONFIG_UNREADABLE: "openclaw.json",
  ALPHACLAW_CONFIG_UNREADABLE: "alphaclaw.json",
  GOOGLE_STATE_UNREADABLE: "gogcli/state.json",
  GOG_CONFIG_UNREADABLE: "gogcli/config.json",
  EXEC_APPROVALS_UNREADABLE: "exec-approvals.json",
  TOPIC_REGISTRY_UNREADABLE: "topic-registry.json",
  SYNC_CRON_CONFIG_UNREADABLE: "cron/system-sync.json",
  AUTH_STORE_UNREADABLE: "openclaw-agent.sqlite",
  MANAGED_UPDATE_ATTEMPT_UNREADABLE: "managed-update-attempt.json",
  ENV_FILE_UNREADABLE: ".env",
  RESTART_INTENT_UNREADABLE: "alphaclaw-restart-intent.json",
});

const displayFile = (error) => {
  const raw = error?.configPath || error?.filePath || error?.file || "";
  if (raw) return path.basename(String(raw));
  return kDefaultFileByCode[error?.code] || "the config file";
};

// Copy contract (kept from the v0.9.73 models/team routes): "AlphaClaw will
// not rewrite <file> because it cannot parse it ...". openclaw.json gets the
// JSON5 explanation; every other file gets the generic torn-write one.
// The refusal comes after the request's work (a Codex sign-in spends its
// OAuth code first), so the copy says nothing was kept and what to redo.
const kUnsupportedSchemaHint = "Nothing was saved. After updating AlphaClaw, make this change again.";
const kUnsupportedSchemaDocsUrl = "https://github.com/garrytan/alphaclaw#openclaw-version";

const configUnreadableEnvelope = (error, { unsupportedSchemaHint = kUnsupportedSchemaHint } = {}) => {
  const file = displayFile(error);
  if (error?.reason === "unsupported_schema") {
    return {
      ok: false,
      error: `${error.message} ${unsupportedSchemaHint}`,
      code: "config_unreadable",
      reason: "unsupported_schema",
      userVersion: error.userVersion,
      supportedSchemas: error.supportedSchemas,
      hint: unsupportedSchemaHint,
      docsUrl: kUnsupportedSchemaDocsUrl,
      file,
      sourceCode: error.code,
    };
  }
  if (error?.code === "AUTH_STORE_UNREADABLE") {
    return {
      ok: false,
      error: `The auth store (${file}) is unavailable or has an unsupported format. AlphaClaw refused to rewrite it.`,
      code: "config_unreadable",
      hint: "Retry after any backup or OpenClaw update finishes. If this persists, use Doctor to diagnose the auth store or restore a verified backup; do not edit SQLite as JSON.",
      file,
      sourceCode: error.code,
    };
  }
  if (error?.code === "ENV_FILE_UNREADABLE") {
    return {
      ok: false,
      error: `AlphaClaw will not rewrite ${file} because it could not read the existing file. Fix file permissions or storage errors, then retry.`,
      code: "config_unreadable",
      hint: "AlphaClaw refused to overwrite an unreadable .env file so existing settings are not lost. Check file permissions and disk health, then retry. Nothing was changed.",
      file,
      sourceCode: error.code,
    };
  }
  const why =
    error?.code === "OPENCLAW_CONFIG_UNREADABLE"
      ? "OpenClaw allows JSON5 and env includes that AlphaClaw does not"
      : "the file is not valid JSON — usually a torn write or a hand edit";
  return {
    ok: false,
    error: `AlphaClaw will not rewrite ${file} because it cannot parse it (${why}). Fix or restore the file, then retry.`,
    code: "config_unreadable",
    hint: kConfigUnreadableHint,
    file,
    sourceCode: error?.code || null,
  };
};

// `status` defaults to 503 (the models/team routes' existing contract); the
// google/nodes routes pass 409 to match their fail-closed neighbors.
const sendIfConfigUnreadable = (res, error, { status = 503, unsupportedSchemaHint } = {}) => {
  if (!isConfigUnreadableError(error)) return false;
  noteConfigUnreadable({ error, source: "route" });
  res.status(error.reason === "unsupported_schema" ? 409 : status).json(configUnreadableEnvelope(error, { unsupportedSchemaHint }));
  return true;
};

// One persisted watchdog event per file per process, so the refusal shows in
// the incidents timeline without a loop of identical rows. Lazy require: this
// util is loaded by modules that boot before the watchdog DB exists.
const kNotedFiles = new Set();
const noteConfigUnreadable = ({ error, source = "unknown", insertWatchdogEvent = null } = {}) => {
  if (!isConfigUnreadableError(error)) return false;
  const filePath = String(error.configPath || error.filePath || error.file || error.code);
  if (kNotedFiles.has(filePath)) return false;
  kNotedFiles.add(filePath);
  try {
    console.warn(
      `[alphaclaw] refusing to rewrite unparseable config ${filePath} (${error.code}): ${error.message}`,
    );
  } catch {}
  try {
    const insert = insertWatchdogEvent || require("../db/watchdog").insertWatchdogEvent;
    insert?.({
      eventType: "config_unreadable",
      source: String(source || "unknown"),
      status: "warning",
      details: { file: filePath, code: error.code, message: String(error.message || "").slice(0, 400) },
    });
  } catch {
    // The watchdog DB may be unavailable (tests, pre-boot); the warn above stands.
  }
  return true;
};

const resetConfigUnreadableNotesForTests = () => kNotedFiles.clear();

module.exports = {
  kConfigUnreadableCodes,
  kConfigUnreadableHint,
  isConfigUnreadableError,
  configUnreadableEnvelope,
  sendIfConfigUnreadable,
  noteConfigUnreadable,
  resetConfigUnreadableNotesForTests,
};
