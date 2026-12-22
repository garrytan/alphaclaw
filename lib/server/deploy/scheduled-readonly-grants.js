"use strict";

// One-shot, fail-open deploy hook that grafts a pre-approved
// `plugins.entries.<pluginId>.config.health.scheduledReadOnlyGrants` array into
// openclaw.json in the gateway-DOWN pre-launch window of a Render deploy
// (new container, after the old gateway stopped, before `alphaclaw start`).
//
// Why a dedicated applier instead of a hand edit on the box: editing
// openclaw.json while EITHER gateway is running trips OpenClaw's config file
// watcher (hybrid reload mode) and forces a forbidden mid-run plugin reload.
// Doing it here, before the server process even starts, is the only window
// with no gateway to watch the file.
//
// Hard contract (DEPLOY-ADD-ON.md, GHOM-1 16:06Z):
//   - FAIL-OPEN: on ANY failure (bad spec, hash mismatch, config-validate
//     failure, write error, unexpected throw) restore the 0600 backup, LOG,
//     and let the gateway boot WITHOUT the grants. Never throw, never a
//     non-zero result that a caller would turn into a non-zero exit.
//   - RUN ONCE: a consumed one-shot marker on the persistent disk means later
//     restarts — including automatic watchdog relaunches — do nothing.
//   - ONLY the grants key changes, and ONLY if openclaw.json still matches the
//     recorded sha256. The write goes through updateOpenclawConfig (locked,
//     atomic, 0600, fail-closed on an unparseable file), never a raw write.
//   - SEPARABLE: inert unless an operator drops a spec file and points
//     ALPHACLAW_SCHEDULED_GRANTS_SPEC at it, so it is safe on every box and
//     droppable without touching anything else.
//
// The real values (the approved jobIds and Garry's private Telegram health
// topic) live ONLY in the operator-dropped spec file at deploy time — never in
// this repo. This module and its tests are value-agnostic.

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const util = require("util");
const { execFileSync } = require("child_process");

const { writeFileAtomic, withFileLockSync } = require("../utils/safe-file");
const { redactSecretText } = require("../utils/redact");
const {
  resolveOpenclawConfigPath,
  readOpenclawConfig,
  readOpenclawConfigForWrite,
  updateOpenclawConfig,
} = require("../openclaw-config");
const { resolveOpenclawChildConfigPath } = require("../openclaw-config-path");

const kDefaultPluginId = "ghome";
// Must stay an `openclaw.json.*` rotation name: the browse secret guard
// (matchesRotatedConfigVariant, lib/server/routes/browse/path-utils.js) only
// protects `openclaw.json` and its rotations from the agent-safe
// /api/browse/read|download endpoints. A full config copy under any other name
// would be readable by an authenticated agent and leak inline credentials. The
// `.pre-` prefix is a recognized protected rotation.
const kBackupBasename = "openclaw.json.pre-scheduled-grants.bak";
const kMarkerBasename = "scheduled-readonly-grants.applied";
const kValidateTimeoutMs = 30_000;
// jobId / plugin ids etc. must never be a prototype-pollution vector when we
// index into plain objects with them.
const kReservedKeys = new Set(["__proto__", "constructor", "prototype"]);

const sha256Hex = (buffer) =>
  crypto.createHash("sha256").update(buffer).digest("hex");

const isHex64 = (value) =>
  typeof value === "string" && /^[0-9a-f]{64}$/i.test(value);

const isPlainObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const isSafeKey = (value) =>
  typeof value === "string" &&
  value.length > 0 &&
  /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) &&
  !kReservedKeys.has(value);

// A scheduled read-only grant is a small, fully-specified routing record. We
// only enforce the shape we persist; the deep semantics are OpenClaw's job and
// are checked by `openclaw config validate` against the installed plugin.
const isGrantEntry = (value) =>
  isPlainObject(value) &&
  typeof value.jobId === "string" &&
  value.jobId.length > 0 &&
  typeof value.scope === "string" &&
  value.scope.length > 0;

// Deep structural equality for arrays of grant objects (order-sensitive on the
// array, key-order-insensitive on each object, exact on nested objects). Uses
// util.isDeepStrictEqual so nested fields (e.g. a target/delivery object) are
// compared, not silently dropped the way a JSON.stringify key-whitelist would.
const grantsEqual = (a, b) => {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
    return false;
  }
  return a.every((entry, i) => util.isDeepStrictEqual(entry, b[i]));
};

// Resolve the installed `openclaw` CLI the same way AlphaClaw's own canary
// does: the bin from the resolvable openclaw package, else a node_modules/.bin
// walk up from here. Returns null when not found (the caller fails open).
const resolveOpenclawBin = ({ fsModule = fs } = {}) => {
  try {
    const pkgJson = require.resolve("openclaw/package.json");
    const pkg = JSON.parse(fsModule.readFileSync(pkgJson, "utf8"));
    const binRel = typeof pkg?.bin === "string" ? pkg.bin : pkg?.bin?.openclaw;
    if (binRel) {
      const resolved = path.resolve(path.dirname(pkgJson), binRel);
      if (fsModule.existsSync(resolved)) return resolved;
    }
  } catch {
    /* fall through to the node_modules walk */
  }
  let current = __dirname;
  for (let depth = 0; depth < 12; depth += 1) {
    const candidate = path.join(current, "node_modules", ".bin", "openclaw");
    if (fsModule.existsSync(candidate)) return candidate;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
};

// Run the installed OpenClaw's own `config validate --json` against the
// candidate config in `configDir`. Throws (so the caller fails open) unless
// OpenClaw reports valid:true AND the target plugin's schema actually
// participated — `config validate` exits 0 with only a warning when a plugin is
// not found or its load path is unavailable, which would otherwise let an
// unapproved/widened grant commit without ever being schema-checked.
const validateOpenclawConfigFile = ({
  configDir,
  stateDir,
  pluginId,
  openclawBin = resolveOpenclawBin(),
  fsModule = fs,
}) => {
  if (!openclawBin) {
    throw new Error("openclaw CLI not found for config validate");
  }
  const scratchTmp = fsModule.mkdtempSync(
    path.join(os.tmpdir(), "alphaclaw-grants-validate-"),
  );
  try {
    // Mirror gatewayEnv() (lib/server/gateway.js): inherit the full process env
    // (so ${ENV} interpolations in plugins.load.paths resolve exactly as the
    // real gateway) and apply the same HOME/OPENCLAW_HOME/XDG_CONFIG_HOME/state
    // overrides. OpenClaw's effective home is OPENCLAW_HOME then HOME; the
    // gateway root is the parent of the state dir (<root>/.openclaw). A
    // throwaway/process-local HOME or a stripped env would let a plugin load
    // path resolve elsewhere or go unavailable, so the probe could pass without
    // the plugin's schema participating. Only TMPDIR is isolated.
    const gatewayRoot = path.dirname(path.resolve(stateDir));
    const env = {
      ...process.env,
      HOME: gatewayRoot,
      OPENCLAW_HOME: gatewayRoot,
      XDG_CONFIG_HOME: stateDir,
      OPENCLAW_STATE_DIR: stateDir,
      OPENCLAW_CONFIG_PATH: resolveOpenclawChildConfigPath(configDir, { fsModule }),
      OPENCLAW_NO_AUTO_UPDATE: "1",
      TMPDIR: scratchTmp,
    };
    // A read-only `config validate` needs no inherited NODE_OPTIONS, and an
    // inherited flag can actively break it: OpenClaw forwards NODE_OPTIONS into
    // worker_threads, which rejects `--report-directory`/`--diagnostic-dir`
    // (and a wrapper's --loader or memory flags only add noise/risk). The real
    // gateway launch strips these too (lib/server/gateway.js). Drop them here
    // so the probe always runs on a clean Node — this is also what keeps the
    // check deterministic under test runners that set NODE_OPTIONS.
    delete env.NODE_OPTIONS;
    const execOpts = {
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: kValidateTimeoutMs,
      maxBuffer: 4 * 1024 * 1024,
    };
    const isNodeScript =
      openclawBin.endsWith(".mjs") || openclawBin.endsWith(".js");
    const argv = isNodeScript
      ? [openclawBin, "config", "validate", "--json"]
      : ["config", "validate", "--json"];
    const file = isNodeScript ? process.execPath : openclawBin;
    let stdout;
    try {
      stdout = execFileSync(file, argv, execOpts);
    } catch (error) {
      // A non-zero exit (invalid config) still prints the JSON verdict on
      // stdout; keep it so we reject on valid:false rather than on exit code.
      stdout = (error && error.stdout) || "";
    }
    let verdict;
    try {
      verdict = JSON.parse(String(stdout));
    } catch {
      throw new Error("could not parse `openclaw config validate --json` output");
    }
    if (verdict.valid !== true) {
      throw new Error("openclaw config validate reported valid:false");
    }
    // Reject when the target plugin's schema did not participate: a
    // "plugin not found" warning on plugins.entries.<id> or an "unavailable /
    // uninspected" warning on plugins.load.paths means the grant was never
    // schema-checked against the real plugin.
    const warnings = Array.isArray(verdict.warnings) ? verdict.warnings : [];
    const uninspected = warnings.find((w) => {
      const p = String(w?.path || "");
      return (
        p === `plugins.entries.${pluginId}` ||
        p.startsWith(`plugins.entries.${pluginId}.`) ||
        p === "plugins.load.paths" ||
        p.startsWith("plugins.load.paths")
      );
    });
    if (uninspected) {
      throw new Error(
        `target plugin schema not inspected during validate (${String(uninspected.path)})`,
      );
    }
    return verdict;
  } finally {
    try {
      fsModule.rmSync(scratchTmp, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
};

// Read + shape-validate the operator-dropped spec file.
const readSpec = ({ specPath, fsModule }) => {
  let raw;
  try {
    raw = fsModule.readFileSync(specPath, "utf8");
  } catch (error) {
    if (error && error.code === "ENOENT") {
      return { ok: false, outcome: "no_spec_file" };
    }
    return { ok: false, outcome: "spec_unreadable", detail: error.message };
  }
  let spec;
  try {
    spec = JSON.parse(raw);
  } catch (error) {
    return { ok: false, outcome: "spec_invalid", detail: error.message };
  }
  if (!isPlainObject(spec)) {
    return { ok: false, outcome: "spec_invalid", detail: "spec is not an object" };
  }
  const pluginId = spec.pluginId === undefined ? kDefaultPluginId : spec.pluginId;
  if (!isSafeKey(pluginId)) {
    return { ok: false, outcome: "spec_invalid", detail: "invalid pluginId" };
  }
  if (!isHex64(spec.expectedSha256)) {
    return { ok: false, outcome: "spec_invalid", detail: "expectedSha256 must be 64 hex chars" };
  }
  if (!Array.isArray(spec.entries) || spec.entries.length === 0) {
    return { ok: false, outcome: "spec_invalid", detail: "entries must be a non-empty array" };
  }
  if (!spec.entries.every(isGrantEntry)) {
    return { ok: false, outcome: "spec_invalid", detail: "entries contains a malformed grant" };
  }
  return {
    ok: true,
    pluginId,
    expectedSha256: spec.expectedSha256.toLowerCase(),
    entries: spec.entries,
    markerPath: typeof spec.markerPath === "string" ? spec.markerPath : null,
  };
};

// Set exactly plugins.entries.<pluginId>.config.health.scheduledReadOnlyGrants,
// creating only the intermediate objects needed. Leaves everything else as-is.
const makeGrantMutator = (pluginId, entries) => (config) => {
  if (!isPlainObject(config.plugins)) config.plugins = {};
  if (!isPlainObject(config.plugins.entries)) config.plugins.entries = {};
  const entry = config.plugins.entries[pluginId];
  if (!isPlainObject(entry)) {
    // Should never happen: the caller checked the plugin is configured.
    throw new Error(`plugin entry ${pluginId} is not an object`);
  }
  if (!isPlainObject(entry.config)) entry.config = {};
  if (!isPlainObject(entry.config.health)) entry.config.health = {};
  entry.config.health.scheduledReadOnlyGrants = entries;
};

const readGrantsFromConfig = (config, pluginId) => {
  const health = config?.plugins?.entries?.[pluginId]?.config?.health;
  return isPlainObject(health) ? health.scheduledReadOnlyGrants : undefined;
};

// The whole run is wrapped so no code path throws: every outcome is a plain
// object and the CLI exits 0 regardless.
const applyScheduledReadOnlyGrantsOnce = ({
  openclawDir,
  specPath,
  fsModule = fs,
  logger = console,
  // Injectable so tests can force a deterministic good/failed check without a
  // live OpenClaw + plugin; production uses the real `openclaw config validate`.
  validate = validateOpenclawConfigFile,
  nowIso = () => new Date().toISOString(),
} = {}) => {
  const log = (message) => {
    try {
      logger.log(`[scheduled-grants] ${message}`);
    } catch {
      /* logging must never break fail-open */
    }
  };
  const warn = (message) => {
    try {
      (logger.warn || logger.log)(`[scheduled-grants] ${message}`);
    } catch {
      /* ignore */
    }
  };

  const done = (outcome, message) => {
    if (message) log(`${outcome}: ${message}`);
    else log(outcome);
    return { outcome };
  };

  try {
    if (!specPath) {
      return done("disabled", "no spec path configured — skipping");
    }

    const spec = readSpec({ specPath, fsModule });
    if (!spec.ok) {
      if (spec.outcome === "no_spec_file") {
        return done("no_spec_file", `no spec at ${specPath} — skipping`);
      }
      warn(`${spec.outcome}: ${spec.detail || ""} — booting without grants`);
      return { outcome: spec.outcome };
    }

    const { pluginId, expectedSha256, entries } = spec;
    const markerPath =
      spec.markerPath || path.join(openclawDir, kMarkerBasename);
    // The backup name is fixed and never operator-overridable: it must stay an
    // `openclaw.json.*` rotation so the browse secret guard keeps this full
    // config copy (inline credentials and all) unreadable to agents.
    const backupPath = path.join(openclawDir, kBackupBasename);

    if (fsModule.existsSync(markerPath)) {
      return done("already_applied", `marker present at ${markerPath}`);
    }

    const configPath = resolveOpenclawConfigPath({ openclawDir });
    let currentBytes;
    try {
      currentBytes = fsModule.readFileSync(configPath);
    } catch (error) {
      if (error && error.code === "ENOENT") {
        return done("no_config", `${configPath} missing — booting without grants`);
      }
      warn(`config_unreadable: ${error.message} — booting without grants`);
      return { outcome: "config_unreadable" };
    }

    const currentSha = sha256Hex(currentBytes);
    if (currentSha !== expectedSha256) {
      // The config drifted from what was approved; never touch it. No marker,
      // so a corrected spec can retry on the next deploy.
      warn(
        `hash_mismatch: expected ${expectedSha256}, found ${currentSha} — booting without grants`,
      );
      return { outcome: "hash_mismatch" };
    }

    // Check the plugin is configured and whether the grants are already present
    // (idempotent re-run) through the shared strict reader (AGENTS: never
    // ad-hoc JSON.parse of openclaw.json). Raw bytes above stay for the hash and
    // backup; the file cannot have changed since (no gateway runs in this
    // window). A parse the shared reader refuses fails open.
    let parsed;
    try {
      parsed = readOpenclawConfigForWrite({ fsModule, openclawDir });
    } catch (error) {
      warn(`config_unparseable: ${error.message} — booting without grants`);
      return { outcome: "config_unparseable" };
    }
    if (!isPlainObject(parsed?.plugins?.entries?.[pluginId])) {
      warn(`plugin_absent: plugins.entries.${pluginId} not configured — booting without grants`);
      return { outcome: "plugin_absent" };
    }

    // Roll the live file back to the backup bytes. Holds the config lock so a
    // rollback can never race updateOpenclawConfig's own writer, and only
    // writes when the live file isn't already the backup (so we never clobber a
    // file that already matches, or churn its mtime for nothing).
    const restoreBackup = (why) => {
      try {
        const backupBytes = fsModule.readFileSync(backupPath);
        withFileLockSync(
          configPath,
          () => {
            let liveNow = null;
            try {
              liveNow = fsModule.readFileSync(configPath);
            } catch {
              liveNow = null;
            }
            if (liveNow && sha256Hex(liveNow) === sha256Hex(backupBytes)) {
              return;
            }
            writeFileAtomic(configPath, backupBytes, { mode: 0o600, fsModule });
          },
          { fsModule, timeoutMs: 1000 },
        );
        log(`restored 0600 backup after ${why}`);
      } catch (error) {
        warn(`restore_failed after ${why}: ${error.message}`);
      }
    };

    if (grantsEqual(readGrantsFromConfig(parsed, pluginId), entries)) {
      writeMarker({ fsModule, markerPath, pluginId, sha: currentSha, nowIso });
      return done("already_present", "grants already match — marked, no write");
    }

    const mutate = makeGrantMutator(pluginId, entries);

    // Validate the EXACT bytes we are about to write on a scratch copy first,
    // so the live file is never even transiently invalid. The scratch config is
    // produced by the same updateOpenclawConfig writer, so its bytes match the
    // live write exactly; plugin schemas resolve from the real state dir.
    const scratchDir = fsModule.mkdtempSync(
      path.join(os.tmpdir(), "alphaclaw-grants-candidate-"),
    );
    const scratchConfig = resolveOpenclawConfigPath({ openclawDir: scratchDir });
    try {
      writeFileAtomic(scratchConfig, currentBytes, { mode: 0o600, fsModule });
      updateOpenclawConfig({ fsModule, openclawDir: scratchDir, mutate });
      try {
        validate({
          configDir: scratchDir,
          stateDir: openclawDir,
          pluginId,
          fsModule,
        });
      } catch (error) {
        // The validate detail can echo config fragments; redact before logging.
        const detail = redactSecretText(
          String((error && (error.stderr || error.message)) || "unknown"),
        );
        warn(`validate_failed: candidate rejected by openclaw config validate — booting without grants (${detail.slice(0, 400)})`);
        return { outcome: "validate_failed" };
      }
    } catch (error) {
      warn(`candidate_build_failed: ${error.message} — booting without grants`);
      return { outcome: "candidate_build_failed" };
    } finally {
      try {
        fsModule.rmSync(scratchDir, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    }

    // Take the 0600 backup immediately before the live write, so there is no
    // window where a stale backup sits next to an unwritten config.
    try {
      writeFileAtomic(backupPath, currentBytes, { mode: 0o600, fsModule });
    } catch (error) {
      warn(`backup_failed: ${error.message} — booting without grants`);
      return { outcome: "backup_failed" };
    }
    const removeBackup = () => {
      try {
        fsModule.rmSync(backupPath, { force: true });
      } catch {
        /* best effort */
      }
    };

    // Candidate validated — apply the identical write to the live config.
    // updateOpenclawConfig is locked + atomic; the hash is re-checked INSIDE
    // its lock (not before it), so no change slipping in between the earlier
    // hash read and the write can ever be overwritten. On a late change the
    // mutate skips the write and the operator's file is left exactly as it was.
    const liveMutate = (config) => {
      let liveBytes;
      try {
        liveBytes = fsModule.readFileSync(configPath);
      } catch {
        return { skipWrite: true, guard: "read_error" };
      }
      if (sha256Hex(liveBytes) !== expectedSha256) {
        return { skipWrite: true, guard: "hash_mismatch" };
      }
      mutate(config);
      return {};
    };

    let liveResult;
    try {
      liveResult = updateOpenclawConfig({ fsModule, openclawDir, mutate: liveMutate });
    } catch (error) {
      // No write happened (throw before the atomic write); drop the backup.
      removeBackup();
      warn(`write_failed: ${error.message} — config left unchanged, booting without grants`);
      return { outcome: "write_failed" };
    }
    if (liveResult && liveResult.guard === "hash_mismatch") {
      removeBackup();
      warn("hash_mismatch_late: config changed before the write — booting without grants");
      return { outcome: "hash_mismatch" };
    }
    if (liveResult && liveResult.guard === "read_error") {
      removeBackup();
      warn("reread_failed under lock: could not re-read config before the write — booting without grants");
      return { outcome: "config_unreadable" };
    }

    // Verify the live file ended up with exactly the grants we intended. We DID
    // write here, so a mismatch rolls back to the validated backup.
    let applied;
    try {
      applied = readOpenclawConfig({ fsModule, openclawDir, fallback: null });
      if (applied === null) throw new Error("live config unreadable after write");
    } catch (error) {
      warn(`verify_read_failed: ${error.message} — restoring backup`);
      restoreBackup("verify_read_failed");
      return { outcome: "verify_failed" };
    }
    if (!grantsEqual(readGrantsFromConfig(applied, pluginId), entries)) {
      warn("verify_failed: live grants do not match — restoring backup");
      restoreBackup("verify_failed");
      return { outcome: "verify_failed" };
    }

    writeMarker({ fsModule, markerPath, pluginId, sha: currentSha, nowIso });
    return done(
      "applied",
      `${entries.length} grant(s) added to plugins.entries.${pluginId}.config.health.scheduledReadOnlyGrants`,
    );
  } catch (error) {
    // Absolute backstop: nothing above should throw, but if it does, fail open.
    warn(`unexpected_error: ${error?.stack || error} — booting without grants`);
    return { outcome: "error" };
  }
};

const writeMarker = ({ fsModule, markerPath, pluginId, sha, nowIso }) => {
  try {
    const payload = `${JSON.stringify(
      { pluginId, appliedAt: nowIso(), configSha256: sha },
      null,
      2,
    )}\n`;
    writeFileAtomic(markerPath, payload, { mode: 0o600, fsModule });
  } catch {
    // A missing marker only risks a re-attempt on a full container restart,
    // which the hash guard already blocks; never fail the boot over it.
  }
};

module.exports = {
  applyScheduledReadOnlyGrantsOnce,
  validateOpenclawConfigFile,
  resolveOpenclawBin,
  // exported for tests
  kDefaultPluginId,
  kBackupBasename,
  kMarkerBasename,
  isGrantEntry,
  grantsEqual,
};
