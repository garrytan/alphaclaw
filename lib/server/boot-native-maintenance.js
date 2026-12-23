const fs = require("node:fs");
const path = require("node:path");
const { collectSecretValues, redactLine } = require("./utils/redact");
const {
  collectCodexMaintenanceInputs,
  readCodexMaintenanceStamp,
  decideCodexMaintenance,
  areCodexSessionsConverted,
  readUnfinishedCodexRun,
  noteCodexRun,
  dropCodexMaintenanceStamp,
  clearCodexRun,
  readOpenclawPackageVersion,
  writeCodexMaintenanceStamp,
  kCodexMigrationConfigDoneLine,
  kCodexMigrationSessionsIfRepairedFlag,
} = require("./boot-native-maintenance-stamp");

// The migration's limit covers the saved sessions, which it reads only when it
// has to: about a minute at 14 GB of sessions on a disk with nothing cached.
const kMigrationStep = { script: "migrate-openclaw-codex.js", label: "Codex migration", timeoutMs: 120_000 };
// Above the sum of the limits inside the script (165 s), so an install that
// is still within its own limit is never killed half way.
const kPluginStep = { script: "reconcile-codex-plugin.js", label: "Codex plugin reconciliation", timeoutMs: 180_000 };
const kDiagnosticsCaptureBytes = 16 * 1024;
const kDiagnosticsShownLines = 3;

const maintenanceError = (code) => Object.assign(new Error(`Boot native maintenance stopped: ${code}`), { code });

const kSecretAssignmentPattern = /\b([\w.-]*(?:token|secret|password|passwd|credential|api[-_]?key|private[-_]?key|cookie|authorization|access|refresh)[\w.-]*["']?\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/gi;

// A child's stderr, as one short redacted line: how many distinct lines it
// wrote and the first few. Each line is masked (the child env's and config's
// secret values, secret-named assignments, known token shapes) and clamped.
const summarizeDiagnostics = (text, { secrets = null } = {}) => {
  const lines = [...new Set(String(text).split(/\r?\n/)
    .map((line) => redactLine(line, { secrets, maxLength: 400 }).replace(kSecretAssignmentPattern, "$1***").slice(0, 160))
    .filter(Boolean))];
  if (lines.length === 0) return null;
  const shown = lines.slice(0, kDiagnosticsShownLines).join(" | ");
  const more = lines.length > kDiagnosticsShownLines ? ` (+${lines.length - kDiagnosticsShownLines} more)` : "";
  return `${lines.length} line${lines.length === 1 ? "" : "s"}: ${shown}${more}`;
};

const defaultLoadAuthStore = (agentId) => require("./auth-store").loadAuthStore(agentId);
const defaultResolvePackageDir = () => require("./openclaw-codex-migration-runtime").resolveCodexMigrationBuild()?.packageDir || null;

const defaultReadDoctorSuccess = ({ managedDir }) => require("./openclaw-boot-migration").readMigrationRecord({ managedDir }).lastSuccess || null;

// The gateway stays down while this runs. Reading the saved sessions is the
// slow part, and the only one the gateway can start without: it only reads,
// or replaces rows in transactions, so it is stopped at the limit and the next
// boot tries again. The runner settles only once the helper's whole process
// group is gone. Everything else throws, which holds the gateway:
//   - this boot lost the lifecycle lease or is shutting down: someone else
//     owns the state then;
//   - the migration was stopped before the config and sign-ins were done: a
//     sign-in can be renamed in the database and not yet in openclaw.json, or
//     still be in an old JSON file that the database lacks. It takes seconds,
//     unless a sign-in in a database needs converting: OpenClaw then copies
//     that whole database first. The watchdog's Doctor has the time for it;
//   - a plugin install was stopped half way: Doctor installs it again.
const runBootNativeMaintenance = async ({
  execFileCmd,
  gatewayEnv,
  hold,
  signal = null,
  logger = console,
  managedDir = null,
  loadAuthStore = defaultLoadAuthStore,
  resolvePackageDir = defaultResolvePackageDir,
  readDoctorSuccess = defaultReadDoctorSuccess,
}) => {
  const assertOwned = () => {
    if (signal?.aborted) throw maintenanceError("boot_native_cancelled");
    if (typeof hold?.isValid !== "function" || !hold.isValid()) {
      throw maintenanceError("boot_lease_expired");
    }
  };
  assertOwned();
  const env = gatewayEnv();
  if (!env.OPENCLAW_CONFIG_PATH || !fs.existsSync(env.OPENCLAW_CONFIG_PATH)) {
    return { status: "skipped", reason: "no-config" };
  }
  const packageDir = (() => { try { return resolvePackageDir(); } catch { return null; } })();
  const collectInputs = () => collectCodexMaintenanceInputs({
    configPath: env.OPENCLAW_CONFIG_PATH,
    stateDir: env.OPENCLAW_STATE_DIR || path.dirname(env.OPENCLAW_CONFIG_PATH),
    packageDir,
    loadAuthStore,
  });
  const startedAt = Date.now();
  let sessionsConverted = false;
  let stamp = null;
  let noted = false;
  if (managedDir) {
    const inputs = collectInputs();
    stamp = readCodexMaintenanceStamp({ managedDir });
    const unfinished = readUnfinishedCodexRun({ managedDir });
    const reason = decideCodexMaintenance({ stamp, inputs }) || (unfinished ? "the last run did not finish" : null);
    if (!reason) {
      logger.log(`[alphaclaw] Codex migration and plugin reconciliation skipped: already done for OpenClaw ${inputs.openclawBuild} with this config (${stamp.completedAt})`);
      return { status: "skipped", reason: "current" };
    }
    logger.log(`[alphaclaw] Codex migration and plugin reconciliation running: ${reason}`);
    sessionsConverted = areCodexSessionsConverted({
      stamp,
      inputs,
      unfinished,
      doctor: readDoctorSuccess({ managedDir }),
      openclawVersion: readOpenclawPackageVersion({ packageDir }),
    });
    noted = noteCodexRun({ managedDir, startedAt, logger });
    // Without the note, the last record would hide that this run was cut short.
    if (!noted && !dropCodexMaintenanceStamp({ managedDir })) {
      if (unfinished) throw maintenanceError("boot_native_config_unfinished");
      logger.warn("[alphaclaw] Codex migration and plugin reconciliation not run: AlphaClaw cannot write its own folder, so a run that is cut short would go unnoticed");
      return { status: "skipped", reason: "unrecordable" };
    }
  }
  const secrets = (() => {
    let config = null;
    try { config = JSON.parse(fs.readFileSync(env.OPENCLAW_CONFIG_PATH, "utf8")); } catch {}
    return collectSecretValues({ env, configObjects: config ? [config] : [] });
  })();
  // → { ok, output }: a failed or stopped helper is logged, never thrown.
  const runStep = async ({ script, args = [], label, timeoutMs, onStdout = null }) => {
    assertOwned();
    let diagnostics = "";
    try {
      const output = await execFileCmd(process.execPath, [path.join(__dirname, "..", "scripts", script), ...args], {
        env,
        timeoutMs,
        processGroup: true,
        signal,
        onOutput: (text, stream) => {
          if (stream === "stdout") onStdout?.(String(text));
          if (stream === "stderr" && diagnostics.length < kDiagnosticsCaptureBytes) {
            diagnostics = (diagnostics + String(text)).slice(0, kDiagnosticsCaptureBytes);
          }
        },
      });
      const summary = summarizeDiagnostics(diagnostics, { secrets });
      if (summary) logger.warn(`[alphaclaw] ${label} completed with diagnostics, ${summary}`);
      else logger.log(`[alphaclaw] ${label} completed`);
      assertOwned();
      return { ok: true, output: String(output || "") };
    } catch (error) {
      assertOwned();
      if (error?.cancelled || error?.name === "AbortError") throw maintenanceError("boot_native_cancelled");
      const summary = summarizeDiagnostics(diagnostics, { secrets });
      const diagnosticsNote = summary ? `; diagnostics, ${summary}` : "";
      if (error?.timedOut || error?.killed) {
        logger.warn(`[alphaclaw] ${label} stopped at its ${timeoutMs / 1000} s limit${diagnosticsNote}`);
      } else {
        const exit = Number.isInteger(error?.code) ? ` (exit ${error.code})` : "";
        logger.warn(`[alphaclaw] ${label} process failed${exit}; continuing admitted boot${diagnosticsNote}`);
      }
      return { ok: false, stopped: Boolean(error?.timedOut || error?.killed), output: String(error?.stdout || "") };
    }
  };

  const record = () => {
    const inputs = managedDir ? collectInputs() : null;
    if (inputs) writeCodexMaintenanceStamp({ managedDir, inputs, logger });
  };
  // Once the config and sign-ins are done, record them at once: a box that
  // goes away while the sessions are read, and comes back on v0.10.431, then
  // starts without waiting. The note still brings the rest back here. Not when
  // the plugin has to be checked for a new build or install.
  let stdout = "";
  const onStdout = (text) => {
    if (stdout.includes(kCodexMigrationConfigDoneLine)) return;
    stdout += text;
    if (!stdout.includes(kCodexMigrationConfigDoneLine) || !stamp || !noted) return;
    try { assertOwned(); } catch { return; }
    const inputs = collectInputs();
    if (inputs && ["openclawBuild", "codexPlugin"].every((key) => stamp.inputs[key] === inputs[key])) record();
  };
  const migration = await runStep({ ...kMigrationStep, args: sessionsConverted ? [kCodexMigrationSessionsIfRepairedFlag] : [], onStdout });
  const configDone = migration.ok || migration.output.includes(kCodexMigrationConfigDoneLine);
  if (migration.stopped && !configDone) throw maintenanceError("boot_native_config_unfinished");
  if (migration.stopped) logger.warn("[alphaclaw] Starting the gateway without checking every saved session for old Codex names; the next boot does it");
  if (migration.ok && noted) noteCodexRun({ managedDir, startedAt, sessionsDone: true, logger });
  const plugin = await runStep(kPluginStep);
  if (plugin.stopped) throw maintenanceError("boot_native_plugin_unfinished");
  if (plugin.ok && (migration.ok || (migration.stopped && noted))) record();
  if (plugin.ok && migration.ok && managedDir) clearCodexRun({ managedDir });
  return { status: "ok" };
};

module.exports = { runBootNativeMaintenance, summarizeDiagnostics };
