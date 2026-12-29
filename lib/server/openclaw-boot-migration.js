const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { writeFileAtomic, withFileLockSync } = require("./utils/safe-file");
const { collectSecretValues } = require("./utils/redact");
const { summarizeDoctorResult } = require("./doctor-outcome");
const { kSessionJsonlRecoverSteps, kSessionJsonlRepeatSentence } = require("./doctor-plain-language");
const { kOpenclawBootMigrationTimeoutMs } = require("./constants");
const { compareVersionParts } = require("./helpers");
const {
  hasExecApprovalsRow: defaultHasExecApprovalsRow,
  isSqliteEraRuntime,
} = require("./openclaw-state-era");

// The pinned OpenClaw only changes when a new AlphaClaw is deployed. Upstream
// defers legacy repairs and database migrations to `openclaw doctor --fix`
// ("After replacing OpenClaw manually, run openclaw doctor --fix before
// starting it"), so the first boot of a new pin runs it once, before the
// gateway starts. A doctor that fails is reported and the gateway starts
// anyway: an invalid config then exits the gateway, and the watchdog's crash
// classifier and medic own that path.
//
//   <managedDir>/openclaw-boot-migration.json
//   {
//     completedForVersion, at,   // the pin a Doctor last completed for
//     lastOutcome: { status, class, reason, detail, captureState,
//       captureCause, openclawVersion, source, durationMs, at },
//                                // the newest Doctor run of any caller
//     failed: { key, detail, reason, attempts, at }
//                                // a deterministic boot/retry failure, remembered
//     lastSuccess: { durationMs, openclawVersion, source, at }
//                                // the newest Doctor that completed (the
//                                // Retry upgrade confirm's downtime estimate)
//     snapshotless: { openclawVersion, captureCause, source, at }
//                                // the newest successful Doctor ran without
//                                // a pre-repair capture; a later success
//                                // that kept one clears it
//     legacyState: { files, status, reason, at }
//                                // the last Doctor run for legacy files on a
//                                // pin that already completed (see below)
//     preUpgradeConfig: { path, fromVersion, toVersion, bytes, sha256, at }
//                                // the newest copy of openclaw.json kept
//                                // before a pin's Doctor (keepPreUpgradeConfig)
//   }
//
// The upgrade for the installed pin is unfinished exactly while
// completedForVersion differs from it: a repair or medic Doctor that fails
// after the pin completed rewrites lastOutcome but never reopens the upgrade.
// Single writer: every Doctor runs under the gateway lifecycle lock in this
// process (the bin-phase channel retirement runs before the server loads).
//
// Failure memory exists so a Doctor OpenClaw will refuse again on the same
// state does not hold every boot for minutes. It cannot freeze: the key is
// what decides the outcome (both versions, the config bytes the Doctor reads,
// the directory layout and ancestor modes the atomic writes and the capture
// check judge); any change retries, and an unchanged key still retries once
// every 24 h. Transient failures (timeout, cancel, ENOSPC, a busy state) are
// never remembered. A Doctor that later completes for the pin — boot, watchdog
// repair or medic — clears it through recordDoctorCompletedForPin.
const kBootMigrationFileName = "openclaw-boot-migration.json";
const kLegacyChannelStateFileName = "openclaw-channel-state.json";
const kRememberedFailureRetryMs = 24 * 60 * 60 * 1000;
const kDoctorImportingSuffix = ".doctor-importing";
// AlphaClaw v0.9.88–v0.9.97 pinned OpenClaw 2026.9.5, the bridge release
// OpenClaw names for most pre-window state.
const kDefaultBridgeVersion = "2026.9.5";

const readMigrationRecord = ({ managedDir, fsModule = fs }) => {
  try {
    const record = JSON.parse(fsModule.readFileSync(path.join(managedDir, kBootMigrationFileName), "utf8"));
    return record && typeof record === "object" && !Array.isArray(record) ? record : {};
  } catch {
    return {};
  }
};

const readCompletedForVersion = ({ managedDir, fsModule = fs }) => {
  const record = readMigrationRecord({ managedDir, fsModule });
  return typeof record.completedForVersion === "string" ? record.completedForVersion : null;
};

const updateMigrationRecord = ({ managedDir, fsModule = fs, mutate }) => {
  const recordPath = path.join(managedDir, kBootMigrationFileName);
  return withFileLockSync(
    recordPath,
    () => {
      const record = readMigrationRecord({ managedDir, fsModule });
      mutate(record);
      writeFileAtomic(recordPath, `${JSON.stringify(record, null, 2)}\n`, { fsModule });
      return record;
    },
    { fsModule },
  );
};

const recordDoctorCompletedForPin = ({ managedDir, version, fsModule = fs, nowFn = Date.now }) =>
  updateMigrationRecord({
    managedDir,
    fsModule,
    mutate: (record) => {
      record.completedForVersion = version;
      record.at = nowFn();
      delete record.failed;
    },
  });

const recordDoctorOutcome = ({ managedDir, outcome, fsModule = fs }) =>
  updateMigrationRecord({
    managedDir,
    fsModule,
    mutate: (record) => {
      record.lastOutcome = outcome;
      if (outcome?.status !== "ok") return;
      record.lastSuccess = {
        durationMs: outcome.durationMs ?? null,
        openclawVersion: outcome.openclawVersion || null,
        source: outcome.source || null,
        at: outcome.at || null,
      };
      if (outcome.captureState === "unavailable") {
        record.snapshotless = {
          openclawVersion: outcome.openclawVersion || null,
          captureCause: outcome.captureCause || null,
          source: outcome.source || null,
          at: outcome.at || null,
        };
      } else if (outcome.captureState === "available") {
        delete record.snapshotless;
      }
    },
  });

// The config bytes change on every boot without changing what Doctor
// decides: OpenClaw stamps meta (lastTouchedAt/Version) whenever it writes,
// and its wizard provenance (wizard.lastRun*), and autotune re-derives
// agents.defaults.maxConcurrent. The key hashes the
// parsed config with those removed and keys sorted; a config AlphaClaw cannot
// parse (JSON5, includes) falls back to its raw bytes.
const canonicalJson = (value) => {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
};

const hashDoctorRelevantConfig = (filePath, fsModule) => {
  let bytes;
  try {
    bytes = fsModule.readFileSync(filePath);
  } catch {
    return null;
  }
  let text = bytes;
  try {
    const config = JSON.parse(bytes.toString("utf8"));
    if (config && typeof config === "object" && !Array.isArray(config)) {
      delete config.meta;
      if (config.wizard && typeof config.wizard === "object") {
        for (const key of Object.keys(config.wizard)) if (key.startsWith("lastRun")) delete config.wizard[key];
        if (!Object.keys(config.wizard).length) delete config.wizard;
      }
      if (config.agents?.defaults && typeof config.agents.defaults === "object") {
        delete config.agents.defaults.maxConcurrent;
        if (!Object.keys(config.agents.defaults).length) delete config.agents.defaults;
        if (!Object.keys(config.agents).length) delete config.agents;
      }
    }
    text = canonicalJson(config);
  } catch {}
  return crypto.createHash("sha256").update(text).digest("hex");
};

const describeLayout = ({ openclawDir, fsModule }) => {
  let symlinked = false;
  let configDir = openclawDir;
  try {
    symlinked = fsModule.lstatSync(openclawDir).isSymbolicLink();
    configDir = fsModule.realpathSync(openclawDir);
  } catch {}
  const ancestors = [];
  for (let dir = configDir; ; dir = path.dirname(dir)) {
    try {
      const stat = fsModule.statSync(dir);
      ancestors.push(`${dir}:${stat.uid}:${stat.gid}:${(stat.mode & 0o7777).toString(8)}`);
    } catch {
      ancestors.push(`${dir}:?`);
    }
    if (path.dirname(dir) === dir) break;
  }
  return { symlinked, configDir, ancestors };
};

const buildFailureKey = ({ openclawDir, installedVersion, alphaclawVersion, fsModule }) => ({
  openclawVersion: installedVersion,
  alphaclawVersion: alphaclawVersion || null,
  configSha: hashDoctorRelevantConfig(path.join(openclawDir, "openclaw.json"), fsModule),
  layout: describeLayout({ openclawDir, fsModule }),
});

const sameKey = (left, right) => JSON.stringify(left ?? null) === JSON.stringify(right ?? null);

const rememberDoctorFailure = ({ managedDir, key, summary, fsModule = fs, nowFn = Date.now }) =>
  updateMigrationRecord({
    managedDir,
    fsModule,
    mutate: (next) => {
      const attempts = next.failed && sameKey(next.failed.key, key) ? Number(next.failed.attempts || 0) + 1 : 1;
      next.failed = {
        key,
        reason: summary.reason,
        detail: summary.detail,
        ...(summary.workspaceMove ? { workspaceMove: summary.workspaceMove } : {}),
        ...(summary.sessionJsonlCount ? { sessionJsonlCount: summary.sessionJsonlCount } : {}),
        attempts,
        at: nowFn(),
      };
    },
  });

const buildFailureMessage = ({ installedVersion, summary }) => {
  const quotedDetail = summary.detail ? ` OpenClaw said: "${summary.detail}"` : "";
  if (summary.reason === "upgrade_window_refused") {
    const bridgeVersion = summary.bridgeVersion || kDefaultBridgeVersion;
    return (
      `⚠️ OpenClaw ${installedVersion}: \`openclaw doctor --fix\` refused to migrate state that predates OpenClaw's July 2026 upgrade support window. ` +
      `Leave the current state directory untouched. If you have a backup taken before this upgrade, restore it into a separate directory, run \`openclaw doctor --fix\` with OpenClaw ${bridgeVersion} there, and once it completes stop AlphaClaw, swap the migrated copy in for the state directory and start it again; anything written after that backup is lost. ` +
      `Without such a backup OpenClaw cannot migrate this state automatically (manual recovery: https://docs.openclaw.ai/install/updating#upgrading-very-old-versions). The gateway is starting anyway, but no repair on OpenClaw ${installedVersion} can migrate it.${quotedDetail}`
    );
  }
  if (summary.reason === "workspace_moved" && summary.workspaceMove) {
    return (
      `⚠️ OpenClaw ${installedVersion}: the data upgrade stopped because the workspace folder's real location changed from ${summary.workspaceMove.from} to ${summary.workspaceMove.to}, and OpenClaw needs a confirmation before it rebinds its saved records. ` +
      (summary.workspaceMove.blocked
        ? `OpenClaw won't rebind them as things stand: ${summary.workspaceMove.blocked} The gateway is starting anyway.`
        : "Open the dashboard and use Confirm the workspace moved, only if the folder really moved. The gateway is starting anyway.")
    );
  }
  if (summary.reason === "session_jsonl_pending") {
    const count = summary.sessionJsonlCount || 1;
    return (
      `⚠️ OpenClaw ${installedVersion}: the data upgrade stopped because ${count} session${count === 1 ? "" : "s"} already in OpenClaw's database still ha${count === 1 ? "s its" : "ve their"} old .jsonl transcript under agents/<id>/sessions/. ` +
      "The gateway is starting anyway, but those sessions stay unavailable and the gateway may never report ready; the watchdog marks it degraded and keeps checking. " +
      `${kSessionJsonlRepeatSentence} ` +
      `To fix it: ${kSessionJsonlRecoverSteps.map((step, index) => `(${index + 1}) ${step}`).join(" ")}${quotedDetail}`
    );
  }
  if (summary.reason === "insufficient_disk") {
    return (
      `⚠️ OpenClaw ${installedVersion}: AlphaClaw did not start OpenClaw's data upgrade. ${summary.detail || "The volume doesn't have room to back up OpenClaw's databases. Starting OpenClaw can still upgrade the databases without those backups, so going back to the older version needs a backup from before the update."} ` +
      "The gateway is starting anyway. Agents whose databases aren't upgraded stay unavailable."
    );
  }
  if (summary.reason === "openclaw_package_refused") {
    return `⚠️ OpenClaw ${installedVersion}: AlphaClaw did not start OpenClaw's data upgrade or the gateway. ${summary.detail || "The pinned OpenClaw package was refused."}`;
  }
  return (
    `⚠️ OpenClaw ${installedVersion}: \`openclaw doctor --fix\` after the version change did not complete (${summary.reason}). ` +
    `The gateway is starting anyway; if it fails, the watchdog repairs and reports it. Starting it can also upgrade the databases without a full backup, so going back to the older version needs a backup from before the update.${quotedDetail}`
  );
};

// Legacy files that appear after the pin's Doctor completed (a backup
// restore, a workspace import, an interrupted import). On the SQLite-era
// OpenClaw a leftover exec-approvals.json blocks every exec-approvals read
// ("Legacy exec approvals exist at …") and an agent's auth-profiles.json makes
// auth calls throw AUTH_PROFILE_MIGRATION_REQUIRED until `doctor --fix`
// imports them, so the boot Doctor runs for them too (upstream 3349d7b8's
// preflight trigger). exec-approvals.json next to an existing SQLite row is
// not pending: the post-Doctor reaper renames that stray. File-era and
// unknown (dev) versions never trigger: there these files are live state.
const detectPendingLegacyState = ({
  openclawDir,
  installedVersion,
  fsModule = fs,
  hasExecApprovalsRow = defaultHasExecApprovalsRow,
  logger = console,
}) => {
  if (!isSqliteEraRuntime(installedVersion)) return [];
  const execApprovalsPath = path.join(openclawDir, "exec-approvals.json");
  const candidates = [`${execApprovalsPath}${kDoctorImportingSuffix}`];
  if (fsModule.existsSync(execApprovalsPath) && !hasExecApprovalsRow({ fsModule, openclawDir, logger })) {
    candidates.push(execApprovalsPath);
  }
  try {
    for (const entry of fsModule.readdirSync(path.join(openclawDir, "agents"), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const agentDir = path.join(openclawDir, "agents", entry.name, "agent");
      candidates.push(path.join(agentDir, "auth-profiles.json"), path.join(agentDir, `auth-profiles.json${kDoctorImportingSuffix}`));
    }
  } catch {}
  const files = [];
  for (const filePath of candidates) {
    try {
      const stat = fsModule.statSync(filePath);
      if (stat.isFile()) files.push({ path: path.relative(openclawDir, filePath), size: stat.size, mtimeMs: stat.mtimeMs });
    } catch {}
  }
  return files.sort((left, right) => left.path.localeCompare(right.path));
};

const runLegacyStateDoctor = async ({
  managedDir,
  installedVersion,
  legacyFiles,
  record,
  runDoctorFix,
  operation,
  notify,
  onDoctorStart,
  onActivity,
  onProgress,
  timeoutMs,
  fsModule,
  nowFn,
  logger,
}) => {
  const names = legacyFiles.map((file) => file.path).join(", ");
  const previous = record.legacyState;
  if (previous && sameKey(previous.files, legacyFiles) && nowFn() - Number(previous.at || 0) < kRememberedFailureRetryMs) {
    logger.warn?.(
      `[alphaclaw] legacy OpenClaw state (${names}) is unchanged since doctor --fix ran for it (${previous.status}); not rerunning it this boot — it retries when those files change, or after 24h`,
    );
    return { status: "skipped", reason: "legacy_state_unchanged", ran: false };
  }
  logger.log?.(`[alphaclaw] OpenClaw ${installedVersion}: legacy state awaits import (${names}); running doctor --fix before the gateway starts`);
  try {
    onDoctorStart?.({ fromVersion: installedVersion, toVersion: installedVersion });
  } catch {}
  const result = await runDoctorFix({
    timeoutMs,
    operation,
    source: "boot",
    ...(onActivity ? { onActivity } : {}),
    ...(onProgress ? { onProgress } : {}),
  });
  const summary = summarizeDoctorResult(result, { secrets: collectSecretValues({ env: process.env }) });
  updateMigrationRecord({
    managedDir,
    fsModule,
    mutate: (next) => {
      next.legacyState = { files: legacyFiles, status: summary.status, reason: summary.reason || null, at: nowFn() };
    },
  });
  if (summary.status === "ok") {
    logger.log?.(`[alphaclaw] doctor --fix completed for legacy OpenClaw state (${names})`);
    return { status: "ok", ran: true, trigger: "legacy_state", reason: null, class: null, detail: null };
  }
  logger.warn?.(`[alphaclaw] doctor --fix for legacy OpenClaw state did not complete (${summary.reason}); starting the gateway anyway`);
  try {
    const quotedDetail = summary.detail ? ` OpenClaw said: "${summary.detail}"` : "";
    await notify?.(
      `⚠️ OpenClaw ${installedVersion}: \`openclaw doctor --fix\` could not import legacy state (${names}) (${summary.reason}). ` +
        `Until it does, OpenClaw refuses exec approvals or the affected agents' auth. The gateway is starting anyway; if it fails, the watchdog repairs and reports it.${quotedDetail}`,
      { eventType: "health", id: `boot-migration-legacy-state-${installedVersion}` },
    );
  } catch {}
  return { status: "failed", ran: true, trigger: "legacy_state", reason: summary.reason, class: summary.class, detail: summary.detail };
};

// Read-only count of legacy <session>.jsonl transcripts under
// agents/<id>/sessions/ before a pin's Doctor: OpenClaw 2026.11.2's Doctor
// verifies and archives them and can stop (session_jsonl_pending) on any it
// cannot, so the boot log says up front how many it will meet.
const countLegacySessionTranscripts = ({ openclawDir, fsModule = fs }) => {
  let files = 0;
  let agents = 0;
  let entries;
  try {
    entries = fsModule.readdirSync(path.join(openclawDir, "agents"), { withFileTypes: true });
  } catch {
    return { files, agents };
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    let names;
    try {
      names = fsModule.readdirSync(path.join(openclawDir, "agents", entry.name, "sessions"));
    } catch {
      continue;
    }
    const count = names.filter((name) => name.endsWith(".jsonl")).length;
    files += count;
    if (count) agents += 1;
  }
  return { files, agents };
};

// A pin's Doctor migrates OpenClaw's databases one way and stamps
// meta.lastTouchedVersion into openclaw.json, which an older OpenClaw then
// refuses. Before that Doctor runs for a change from a completed pin (a
// first install has nothing to go back to), openclaw.json is copied once per target
// version to .alphaclaw/openclaw.json.pre-<version> (0600, written to a temp
// file and renamed into place). A later boot trusts it only when its bytes
// match the sha256 on the record, so a retry after a failed run keeps the copy
// from before the first one, and a torn or unrecorded copy is rewritten while
// openclaw.json is still the old version's (never once the new one stamped it),
// so going back has the config to restore beside the databases'
// *.pre-startup-migration-*.bak copies. A failed copy is logged and the
// upgrade goes ahead.
const sha256Hex = (content) => crypto.createHash("sha256").update(content).digest("hex");

const stripJson5CommentsAndSingleQuotes = (text) => {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\"") {
      out += ch;
      i += 1;
      while (i < text.length) {
        const c = text[i];
        out += c;
        i += 1;
        if (c === "\\" && i < text.length) {
          out += text[i];
          i += 1;
        } else if (c === "\"") {
          break;
        }
      }
      continue;
    }
    if (ch === "'") {
      out += "\"";
      i += 1;
      while (i < text.length) {
        const c = text[i];
        i += 1;
        if (c === "\\" && i < text.length) {
          const next = text[i];
          i += 1;
          out += next === "'" ? "'" : `\\${next}`;
        } else if (c === "\"") {
          out += '\\"';
        } else if (c === "'") {
          out += "\"";
          break;
        } else {
          out += c;
        }
      }
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      i += 2;
      while (i < text.length && text[i] !== "\n" && text[i] !== "\r") i += 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end === -1) return null;
      i = end + 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
};

const normalizeJson5ToJson = (text) => {
  const stripped = stripJson5CommentsAndSingleQuotes(text);
  if (stripped === null) return null;
  let out = "";
  let i = 0;
  let prevToken = "";
  while (i < stripped.length) {
    const ch = stripped[i];
    if (ch === "\"") {
      out += ch;
      i += 1;
      while (i < stripped.length) {
        const c = stripped[i];
        out += c;
        i += 1;
        if (c === "\\" && i < stripped.length) {
          out += stripped[i];
          i += 1;
        } else if (c === "\"") {
          break;
        }
      }
      prevToken = "\"";
      continue;
    }
    if (/\s/.test(ch)) {
      out += ch;
      i += 1;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < stripped.length && /\s/.test(stripped[j])) j += 1;
      if (stripped[j] === "}" || stripped[j] === "]") {
        i += 1;
        continue;
      }
      out += ch;
      prevToken = ",";
      i += 1;
      continue;
    }
    if ((prevToken === "{" || prevToken === ",") && /[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < stripped.length && /[A-Za-z0-9_$]/.test(stripped[j])) j += 1;
      let k = j;
      while (k < stripped.length && /\s/.test(stripped[k])) k += 1;
      const ident = stripped.slice(i, j);
      if (stripped[k] === ":") {
        out += JSON.stringify(ident);
        prevToken = "\"";
      } else {
        out += ident;
        prevToken = "v";
      }
      i = j;
      continue;
    }
    out += ch;
    prevToken = ch;
    i += 1;
  }
  return out;
};

const parseMetaLastTouchedVersion = (text) => {
  try {
    const value = JSON.parse(text)?.meta?.lastTouchedVersion;
    return typeof value === "string" ? value : null;
  } catch {
    const normalized = normalizeJson5ToJson(text);
    if (!normalized) return null;
    try {
      const value = JSON.parse(normalized)?.meta?.lastTouchedVersion;
      return typeof value === "string" ? value : null;
    } catch {
      return null;
    }
  }
};

const isStampedBy = (content, version) => {
  if (!version) return false;
  return parseMetaLastTouchedVersion(String(content)) === version;
};

const isVerifiedPreUpgradeConfig = ({
  kept,
  target,
  installedVersion,
  completedForVersion = null,
  completedAt = null,
  fsModule,
}) => {
  if (!kept || typeof kept !== "object" || kept.path !== target) return false;
  if (kept.toVersion && kept.toVersion !== installedVersion) return false;
  if (kept.fromVersion && completedForVersion && kept.fromVersion !== completedForVersion) return false;
  if (typeof completedAt === "number" && typeof kept.at === "number" && kept.at < completedAt) return false;
  if (typeof kept.sha256 !== "string" || !kept.sha256) return false;
  if (typeof fsModule.lstatSync === "function") {
    let stat = null;
    try {
      stat = fsModule.lstatSync(target);
    } catch {
      return false;
    }
    if (!stat || stat.isSymbolicLink() || !stat.isFile() || (stat.mode & 0o077) !== 0) return false;
  }
  let existing = null;
  try {
    existing = fsModule.readFileSync(target);
  } catch {
    return false;
  }
  return Boolean(existing?.length) && sha256Hex(existing) === kept.sha256;
};

const keepPreUpgradeConfig = ({
  managedDir,
  openclawDir,
  installedVersion,
  completedForVersion,
  fsModule = fs,
  nowFn = Date.now,
  logger = console,
}) => {
  if (compareVersionParts(installedVersion, completedForVersion) <= 0) {
    logger.log?.(
      `[alphaclaw] OpenClaw ${completedForVersion} → ${installedVersion} is not an upgrade: no copy of openclaw.json is kept, and the existing copies and the migration record's preUpgradeConfig are left as they are`,
    );
    return null;
  }
  const target = path.join(managedDir, `openclaw.json.pre-${installedVersion}`);
  const keptLine = `[alphaclaw] openclaw.json from before the upgrade to OpenClaw ${installedVersion} is kept at ${target}`;
  try {
    const record = readMigrationRecord({ managedDir, fsModule });
    const kept = record.preUpgradeConfig;
    const completedAt = typeof record.at === "number" ? record.at : null;
    if (isVerifiedPreUpgradeConfig({ kept, target, installedVersion, completedForVersion, completedAt, fsModule })) {
      logger.log?.(keptLine);
      return target;
    }
    const content = fsModule.readFileSync(path.join(openclawDir, "openclaw.json"));
    if (!content.length) throw new Error("openclaw.json is empty");
    if (isStampedBy(content, installedVersion)) {
      logger.warn?.(
        `[alphaclaw] no verified copy of openclaw.json from before the upgrade to OpenClaw ${installedVersion}: the current file was already written by ${installedVersion}${fsModule.existsSync(target) ? `, and ${target} is left as it is` : ""}`,
      );
      return null;
    }
    writeFileAtomic(target, content, { fsModule, mode: 0o600 });
    fsModule.chmodSync(target, 0o600);
    try {
      updateMigrationRecord({
        managedDir,
        fsModule,
        mutate: (record) => {
          record.preUpgradeConfig = {
            path: target,
            fromVersion: completedForVersion,
            toVersion: installedVersion,
            bytes: content.length,
            sha256: sha256Hex(content),
            at: nowFn(),
          };
        },
      });
    } catch (error) {
      logger.warn?.(`[alphaclaw] kept openclaw.json at ${target} but could not note it on the migration record: ${error.message}`);
    }
    logger.log?.(keptLine);
    return target;
  } catch (error) {
    logger.warn?.(`[alphaclaw] could not keep a copy of openclaw.json before the upgrade to OpenClaw ${installedVersion}: ${error.message}`);
    return null;
  }
};

// Fail-closed pre-upgrade snapshot gate for bin-phase OpenClaw CLI commands
// (e.g. openclaw-package-override installing or restoring @openclaw/codex
// before Doctor runs). Reuses keepPreUpgradeConfig as the single writer, then
// verifies both the 0600 file on disk and its persisted sha256 receipt in
// openclaw-boot-migration.json before allowing any CLI to stamp openclaw.json.
const ensureVerifiedPreUpgradeConfig = ({
  managedDir,
  openclawDir,
  installedVersion,
  fsModule = fs,
  nowFn = Date.now,
  logger = console,
}) => {
  if (!installedVersion) return { ok: true, status: "skipped", reason: "version_unknown", path: null };
  const configPath = path.join(openclawDir, "openclaw.json");
  if (!fsModule.existsSync(configPath)) return { ok: true, status: "skipped", reason: "no_config", path: null };

  const recordPath = path.join(managedDir, kBootMigrationFileName);
  let record = {};
  if (fsModule.existsSync(recordPath)) {
    try {
      const parsed = JSON.parse(fsModule.readFileSync(recordPath, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return {
          ok: false,
          status: "failed",
          reason: "migration_record_unreadable",
          detail: `${kBootMigrationFileName} is not a JSON object`,
          path: null,
        };
      }
      record = parsed;
    } catch (error) {
      return {
        ok: false,
        status: "failed",
        reason: "migration_record_unreadable",
        detail: `${kBootMigrationFileName} is unreadable: ${error.message}`,
        path: null,
      };
    }
  }

  let completedForVersion =
    typeof record.completedForVersion === "string" && record.completedForVersion.trim()
      ? record.completedForVersion.trim()
      : null;
  let completedFromLegacy = false;
  if (!completedForVersion) {
    const legacyPath = path.join(managedDir, kLegacyChannelStateFileName);
    if (fsModule.existsSync(legacyPath)) {
      try {
        const legacy = JSON.parse(fsModule.readFileSync(legacyPath, "utf8"));
        if (!legacy || typeof legacy !== "object" || Array.isArray(legacy)) {
          return {
            ok: false,
            status: "failed",
            reason: "migration_record_unreadable",
            detail: `${kLegacyChannelStateFileName} is not a JSON object`,
            path: null,
          };
        }
        const legacyVersion = legacy?.configMigration?.completedForVersion;
        if (typeof legacyVersion === "string" && legacyVersion.trim()) {
          completedForVersion = legacyVersion.trim();
          completedFromLegacy = true;
        }
      } catch (error) {
        return {
          ok: false,
          status: "failed",
          reason: "migration_record_unreadable",
          detail: `${kLegacyChannelStateFileName} is unreadable: ${error.message}`,
          path: null,
        };
      }
    }
  }
  if (!completedForVersion) return { ok: true, status: "skipped", reason: "first_install", path: null };
  if (compareVersionParts(installedVersion, completedForVersion) <= 0) {
    keepPreUpgradeConfig({ managedDir, openclawDir, installedVersion, completedForVersion, fsModule, nowFn, logger });
    return { ok: true, status: "skipped", reason: "not_upgrade", path: null };
  }

  if (completedFromLegacy) {
    try {
      recordDoctorCompletedForPin({ managedDir, version: completedForVersion, fsModule, nowFn });
    } catch (error) {
      return {
        ok: false,
        status: "failed",
        reason: "snapshot_unverified",
        detail: `could not import prior pin ${completedForVersion} from ${kLegacyChannelStateFileName}: ${error.message}`,
        path: null,
      };
    }
  }

  keepPreUpgradeConfig({ managedDir, openclawDir, installedVersion, completedForVersion, fsModule, nowFn, logger });

  const target = path.join(managedDir, `openclaw.json.pre-${installedVersion}`);
  let persisted = null;
  let persistedCompletedAt = null;
  try {
    const parsed = JSON.parse(fsModule.readFileSync(recordPath, "utf8"));
    persisted = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed.preUpgradeConfig : null;
    persistedCompletedAt = typeof parsed?.at === "number" ? parsed.at : null;
  } catch (error) {
    return {
      ok: false,
      status: "failed",
      reason: "receipt_unreadable",
      detail: `could not read ${kBootMigrationFileName} after snapshot: ${error.message}`,
      path: null,
    };
  }
  if (
    isVerifiedPreUpgradeConfig({
      kept: persisted,
      target,
      installedVersion,
      completedForVersion,
      completedAt: persistedCompletedAt,
      fsModule,
    })
  ) {
    return { ok: true, status: "kept", reason: null, path: target };
  }

  let liveContent = null;
  try {
    liveContent = fsModule.readFileSync(configPath);
  } catch (error) {
    return {
      ok: false,
      status: "failed",
      reason: "config_unreadable",
      detail: `could not read ${configPath}: ${error.message}`,
      path: null,
    };
  }
  if (liveContent.length && isStampedBy(liveContent, installedVersion)) {
    return { ok: true, status: "already_stamped", reason: "already_stamped", path: null };
  }
  return {
    ok: false,
    status: "failed",
    reason: "snapshot_unverified",
    detail: `could not persist and verify ${target} and its sha256 receipt in ${kBootMigrationFileName} before upgrading to ${installedVersion}`,
    path: null,
  };
};

const runBootMigration = async ({
  managedDir,
  openclawDir,
  installedVersion,
  alphaclawVersion = null,
  runDoctorFix,
  operation = null,
  notify = null,
  // Boot timeline hooks (boot-progress/): called only when Doctor actually
  // starts, and on every chunk of its output (proof of life, never content).
  onDoctorStart = null,
  onActivity = null,
  // The Doctor heartbeat's { elapsedMs, sinceOutputMs, progress } (boot card).
  onProgress = null,
  timeoutMs = kOpenclawBootMigrationTimeoutMs,
  fsModule = fs,
  nowFn = Date.now,
  logger = console,
  hasExecApprovalsRow = defaultHasExecApprovalsRow,
} = {}) => {
  if (!installedVersion) return { status: "skipped", reason: "version_unknown" };
  if (!fsModule.existsSync(path.join(openclawDir, "openclaw.json"))) return { status: "skipped", reason: "no_config" };
  const record = readMigrationRecord({ managedDir, fsModule });
  const completedForVersion = typeof record.completedForVersion === "string" ? record.completedForVersion : null;
  if (completedForVersion === installedVersion) {
    if (
      record.preUpgradeConfig?.toVersion &&
      compareVersionParts(record.preUpgradeConfig.toVersion, installedVersion) > 0 &&
      (typeof record.at !== "number" ||
        (typeof record.preUpgradeConfig.at === "number" && record.at <= record.preUpgradeConfig.at))
    ) {
      try {
        updateMigrationRecord({
          managedDir,
          fsModule,
          mutate: (current) => {
            const floor = typeof current.preUpgradeConfig?.at === "number" ? current.preUpgradeConfig.at + 1 : 0;
            current.at = Math.max(nowFn(), floor);
          },
        });
      } catch (error) {
        logger.warn?.(
          `[alphaclaw] could not note return to OpenClaw ${installedVersion} on ${kBootMigrationFileName}: ${error.message}`,
        );
      }
    }
    const legacyFiles = detectPendingLegacyState({ openclawDir, installedVersion, fsModule, hasExecApprovalsRow, logger });
    if (!legacyFiles.length) return { status: "ok", ran: false };
    return runLegacyStateDoctor({
      managedDir,
      installedVersion,
      legacyFiles,
      record,
      runDoctorFix,
      operation,
      notify,
      onDoctorStart,
      onActivity,
      onProgress,
      timeoutMs,
      fsModule,
      nowFn,
      logger,
    });
  }
  const key = buildFailureKey({ openclawDir, installedVersion, alphaclawVersion, fsModule });
  const remembered = record.failed;
  if (remembered && sameKey(remembered.key, key) && nowFn() - Number(remembered.at || 0) < kRememberedFailureRetryMs) {
    logger.warn?.(
      `[alphaclaw] doctor --fix for OpenClaw ${installedVersion} failed on this exact state before (${remembered.reason}); not rerunning it this boot — it retries when the config, layout or a version changes, or after 24h`,
    );
    return { status: "skipped", reason: "remembered_failure", class: "deterministic", detail: remembered.detail || null, ran: false };
  }
  const preUpgradeConfigPath = completedForVersion
    ? keepPreUpgradeConfig({ managedDir, openclawDir, installedVersion, completedForVersion, fsModule, nowFn, logger })
    : null;
  if (completedForVersion) {
    const transcripts = countLegacySessionTranscripts({ openclawDir, fsModule });
    logger.log?.(
      `[alphaclaw] before doctor --fix: ${transcripts.files} legacy session transcript file(s) (*.jsonl) under agents/*/sessions in ${transcripts.agents} agent(s)`,
    );
  }
  logger.log?.(
    `[alphaclaw] OpenClaw ${completedForVersion ? `${completedForVersion} → ` : ""}${installedVersion}: running doctor --fix before the gateway starts`,
  );
  logger.log?.(`[alphaclaw] doctor --fix ceiling: ${Math.round(timeoutMs / 60_000)} min, sized from the OpenClaw state`);
  try {
    onDoctorStart?.({ fromVersion: completedForVersion, toVersion: installedVersion, preUpgradeConfigPath });
  } catch {}
  const doctorStartedAt = nowFn();
  const result = await runDoctorFix({
    timeoutMs,
    operation,
    source: "boot",
    ...(onActivity ? { onActivity } : {}),
    ...(onProgress ? { onProgress } : {}),
  });
  const summary = summarizeDoctorResult(result, { secrets: collectSecretValues({ env: process.env }) });
  const captureUnavailable = summary.captureState === "unavailable" ? { cause: summary.captureCause } : null;
  if (summary.status === "ok") {
    recordDoctorCompletedForPin({ managedDir, version: installedVersion, fsModule, nowFn });
    // The only estimate the next pin change's "upgrading" notice quotes: a
    // repair, Retry or legacy-state run of the same Doctor is no guide to it.
    if (completedForVersion && completedForVersion !== installedVersion) {
      try {
        updateMigrationRecord({
          managedDir,
          fsModule,
          mutate: (record) => {
            record.lastPinUpgrade = {
              durationMs: Math.max(0, nowFn() - doctorStartedAt),
              fromVersion: completedForVersion,
              toVersion: installedVersion,
              at: nowFn(),
            };
          },
        });
      } catch (error) {
        logger.warn?.(`[alphaclaw] could not record the pin upgrade's duration: ${error.message}`);
      }
    }
    logger.log?.(`[alphaclaw] doctor --fix completed for OpenClaw ${installedVersion}`);
    if (captureUnavailable) {
      try {
        await notify?.(
          `OpenClaw's data upgrade to ${installedVersion} finished, but without a safety snapshot. OpenClaw said: ${captureUnavailable.cause || "no reason given"}. ` +
            "Nothing is broken. To let future upgrades take one, see “Symlinked state directory” in docs/upgrade-troubleshooting.md (usually `chmod +t` on the directory named).",
          {
            eventType: "health",
            id: `boot-migration-no-snapshot-${installedVersion}-${crypto.createHash("sha256").update(String(captureUnavailable.cause)).digest("hex").slice(0, 12)}`,
          },
        );
      } catch {}
    }
    return { status: "ok", ran: true, reason: null, class: null, detail: null, captureUnavailable, doctorSummary: result?.reportLine || null };
  }
  logger.warn?.(
    `[alphaclaw] doctor --fix for OpenClaw ${installedVersion} did not complete (${summary.reason}); starting the gateway anyway`,
  );
  if (summary.class === "deterministic") {
    try {
      rememberDoctorFailure({ managedDir, key, summary, fsModule, nowFn });
    } catch (error) {
      logger.warn?.(`[alphaclaw] could not remember the doctor --fix failure: ${error.message}`);
    }
  }
  try {
    await notify?.(buildFailureMessage({ installedVersion, summary }), {
      eventType: "health",
      id: `boot-migration-failed-${installedVersion}`,
    });
  } catch {}
  return {
    status: "failed",
    ran: true,
    reason: summary.reason,
    class: summary.class,
    detail: summary.detail,
    captureUnavailable,
    doctorSummary: result?.reportLine || null,
  };
};

// Adds facts measured after the run (the recovery copy's size, read once the
// gateway serves) to lastOutcome.report, only while lastOutcome is still the
// run recorded at `at`.
const patchLastDoctorReport = ({ managedDir, at, patch, fsModule = fs }) =>
  updateMigrationRecord({
    managedDir,
    fsModule,
    mutate: (record) => {
      if (!record.lastOutcome?.report || record.lastOutcome.at !== at) return;
      record.lastOutcome.report = { ...record.lastOutcome.report, ...patch };
    },
  });

module.exports = {
  kBootMigrationFileName,
  kDefaultBridgeVersion,
  kRememberedFailureRetryMs,
  buildFailureKey,
  detectPendingLegacyState,
  ensureVerifiedPreUpgradeConfig,
  keepPreUpgradeConfig,
  patchLastDoctorReport,
  sameKey,
  rememberDoctorFailure,
  readCompletedForVersion,
  readMigrationRecord,
  recordDoctorCompletedForPin,
  recordDoctorOutcome,
  runBootMigration,
};
