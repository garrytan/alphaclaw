#!/usr/bin/env node
/**
 * Reusable OpenClaw pin-upgrade and rollback preflight rehearsal script.
 *
 * Accepts a JSON candidate tuple (priorPin, targetPin, priorTarballs,
 * targetTarballs, stateDir, mode: "schema-neutral" | "one-way"), runs
 * deterministic preflight checks, and emits a structured JSON receipt
 * ({ ok, timings, checks, invariants, failures }) to stdout.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const {
  kOpenclawPackagesEnvKey,
  kCodexPackageName,
  checkOpenclawPackageSetting,
  parseOpenclawPackagesSetting,
} = require("../../lib/server/openclaw-package-override");
const {
  kBootMigrationFileName,
  ensureVerifiedPreUpgradeConfig,
} = require("../../lib/server/openclaw-boot-migration");
const { readOpenclawConfig } = require("../../lib/server/openclaw-config");
const { timingSafeStringEqual } = require("../../lib/server/utils/timing-safe");
const { compareVersionParts } = require("../../lib/server/helpers");

const kScriptFile = fileURLToPath(import.meta.url);
const kDefaultRepoRoot = path.resolve(path.dirname(kScriptFile), "../..");
const kDefaultAlphaclawBin = path.join(kDefaultRepoRoot, "bin", "alphaclaw.js");

export const kReceiptSchemaVersion = 1;
export const kModes = Object.freeze(["schema-neutral", "one-way"]);
export const kExactVersionPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/;
export const kSha256Pattern = /^[0-9a-f]{64}$/i;

const kHashChunkBytes = 1024 * 1024;
const kSqliteBusyTimeoutMs = 2000;
const kIgnoredWorkspaceDirs = new Set([".git", "node_modules"]);
const kTarballRoles = new Set(["core", "codex"]);

const isPlainObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const sha256Text = (v) => crypto.createHash("sha256").update(String(v), "utf8").digest("hex");
const sha256Buffer = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
const roundMs = (start) => Math.round((performance.now() - start) * 100) / 100;
const isPathInside = (candidate, parentDir) =>
  Boolean(candidate && parentDir) && (candidate === parentDir || candidate.startsWith(parentDir + path.sep));

const hashFileStreamSync = (filePath, { noFollow = false } = {}) => {
  const flags = fs.constants.O_RDONLY | (noFollow && fs.constants.O_NOFOLLOW ? fs.constants.O_NOFOLLOW : 0);
  const fd = fs.openSync(filePath, flags);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      const err = new Error("not_regular_file");
      err.code = "NOT_REGULAR_FILE";
      throw err;
    }
    const hash = crypto.createHash("sha256");
    const chunk = Buffer.allocUnsafe(Math.min(kHashChunkBytes, Math.max(stat.size, 1)));
    let bytes = 0;
    while (true) {
      const n = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (n <= 0) break;
      hash.update(chunk.subarray(0, n));
      bytes += n;
    }
    return { sha256: hash.digest("hex"), bytes, stat };
  } finally {
    fs.closeSync(fd);
  }
};

const canonicalizeJson = (value) => {
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  if (!isPlainObject(value)) return value;
  const sorted = {};
  for (const key of Object.keys(value).sort()) {
    if (value[key] !== undefined) sorted[key] = canonicalizeJson(value[key]);
  }
  return sorted;
};

const normalizeTarballList = (raw, fieldName, errors) => {
  if (raw == null) {
    errors.push(`${fieldName} is required (array or { core, codex } object)`);
    return [];
  }
  let items = [];
  if (Array.isArray(raw)) {
    items = raw;
  } else if (isPlainObject(raw)) {
    for (const [role, entry] of Object.entries(raw)) {
      if (entry == null) continue;
      if (!isPlainObject(entry)) errors.push(`${fieldName}.${role} must be an object with { path, sha256 }`);
      else items.push({ ...entry, role: entry.role || role });
    }
  } else {
    errors.push(`${fieldName} must be an array or object`);
    return [];
  }

  const normalized = [];
  const seenRoles = new Set();
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const label = `${fieldName}[${i}]`;
    if (!isPlainObject(item)) {
      errors.push(`${label} must be an object`);
      continue;
    }
    const role = item.role || (item.name === kCodexPackageName ? "codex" : "core");
    if (!kTarballRoles.has(role)) {
      errors.push(`${label}.role must be "core" or "codex"`);
      continue;
    }
    if (seenRoles.has(role)) {
      errors.push(`${fieldName} contains duplicate role "${role}"`);
      continue;
    }
    seenRoles.add(role);

    const filePath = typeof item.path === "string" ? item.path.trim() : "";
    if (!filePath || !path.isAbsolute(filePath)) {
      errors.push(`${label}.path must be an absolute path`);
      continue;
    }
    const sha = typeof item.sha256 === "string" ? item.sha256.trim().toLowerCase() : "";
    if (!kSha256Pattern.test(sha)) {
      errors.push(`${label}.sha256 must be a 64-character hex digest`);
      continue;
    }
    normalized.push({ role, name: role === "codex" ? kCodexPackageName : "openclaw", path: filePath, sha256: sha });
  }

  if (seenRoles.has("codex") && !seenRoles.has("core")) {
    errors.push(`${fieldName} includes "codex" without a matching "core" openclaw tarball`);
  }
  return normalized.sort((a, b) => a.role.localeCompare(b.role));
};

const validateExpectedSchemas = (raw, errors) => {
  if (raw == null) return null;
  if (!isPlainObject(raw)) {
    errors.push("expectedSchemas must be an object");
    return null;
  }
  const normalized = {};
  for (const side of ["prior", "target"]) {
    if (raw[side] == null) continue;
    if (!isPlainObject(raw[side])) {
      errors.push(`expectedSchemas.${side} must be an object`);
      continue;
    }
    normalized[side] = {};
    for (const dbKind of ["state", "agent"]) {
      const val = raw[side][dbKind];
      if (val == null) continue;
      if (!Number.isInteger(val) || val < 0) errors.push(`expectedSchemas.${side}.${dbKind} must be a non-negative integer`);
      else normalized[side][dbKind] = val;
    }
  }
  return normalized;
};

export const validateTuple = (rawTuple) => {
  const errors = [];
  if (!isPlainObject(rawTuple)) {
    return { ok: false, errors: ["tuple must be a JSON object"], tuple: null, tupleSha256: null };
  }

  const priorPin = typeof rawTuple.priorPin === "string" ? rawTuple.priorPin.trim() : "";
  const targetPin = typeof rawTuple.targetPin === "string" ? rawTuple.targetPin.trim() : "";
  const mode = typeof rawTuple.mode === "string" ? rawTuple.mode.trim() : "";
  const stateDir = typeof rawTuple.stateDir === "string" ? rawTuple.stateDir.trim() : "";

  if (!kExactVersionPattern.test(priorPin)) errors.push("priorPin must be an exact version such as 2026.12.4");
  if (!kExactVersionPattern.test(targetPin)) errors.push("targetPin must be an exact version such as 2026.12.6");
  if (!kModes.includes(mode)) errors.push(`mode must be one of: ${kModes.join(", ")}`);
  if (!stateDir || !path.isAbsolute(stateDir)) errors.push("stateDir must be an absolute path");

  const priorTarballs = normalizeTarballList(rawTuple.priorTarballs, "priorTarballs", errors);
  const targetTarballs = normalizeTarballList(rawTuple.targetTarballs, "targetTarballs", errors);
  const expectedSchemas = validateExpectedSchemas(rawTuple.expectedSchemas, errors);

  const optionalAbsPath = (field) => {
    if (rawTuple[field] == null) return null;
    const val = typeof rawTuple[field] === "string" ? rawTuple[field].trim() : "";
    if (!val || !path.isAbsolute(val)) {
      errors.push(`${field} must be an absolute path when provided`);
      return null;
    }
    return val;
  };

  const installDir = optionalAbsPath("installDir") || kDefaultRepoRoot;
  const managedDir = optionalAbsPath("managedDir") || (stateDir ? path.join(path.dirname(stateDir), ".alphaclaw") : null);
  const stagingParentDir = optionalAbsPath("stagingParentDir");
  const workspaceDir = optionalAbsPath("workspaceDir");
  const compareWorkspaceDir = optionalAbsPath("compareWorkspaceDir");

  let expectedWorkspaceSha256 = null;
  if (rawTuple.expectedWorkspaceSha256 != null) {
    const val = typeof rawTuple.expectedWorkspaceSha256 === "string" ? rawTuple.expectedWorkspaceSha256.trim().toLowerCase() : "";
    if (!kSha256Pattern.test(val)) errors.push("expectedWorkspaceSha256 must be a 64-character hex digest when provided");
    else expectedWorkspaceSha256 = val;
  }

  if (errors.length > 0) return { ok: false, errors, tuple: null, tupleSha256: null };

  const tuple = {
    priorPin,
    targetPin,
    priorTarballs,
    targetTarballs,
    stateDir,
    mode,
    installDir,
    managedDir,
    stagingParentDir,
    workspaceDir,
    compareWorkspaceDir,
    expectedWorkspaceSha256,
    expectedSchemas,
    requireExistingSnapshot: Boolean(rawTuple.requireExistingSnapshot),
    allowEmptyWorkspace: Boolean(rawTuple.allowEmptyWorkspace),
  };
  return { ok: true, errors: [], tuple, tupleSha256: sha256Text(JSON.stringify(canonicalizeJson(tuple))) };
};

export const buildPackagesEnvValue = (pin, tarballs) =>
  tarballs
    .map((e) => (e.role === "codex" ? `${kCodexPackageName}@${pin}:${e.path}:${e.sha256}` : `${pin}:${e.path}:${e.sha256}`))
    .join(",");

export const verifyTarballsSha256 = ({ priorPin, targetPin, priorTarballs, targetTarballs, stateDir }) => {
  let resolvedStateDir = path.resolve(stateDir);
  try {
    resolvedStateDir = fs.realpathSync(stateDir);
  } catch {}

  const allEntries = [
    ...priorTarballs.map((e) => ({ pin: priorPin, side: "prior", ...e })),
    ...targetTarballs.map((e) => ({ pin: targetPin, side: "target", ...e })),
  ];

  const entries = allEntries.map((entry) => {
    const base = { side: entry.side, pin: entry.pin, role: entry.role, name: entry.name, file: path.basename(entry.path), expectedSha256: entry.sha256 };
    let lst;
    try {
      lst = fs.lstatSync(entry.path);
    } catch {
      return { ...base, ok: false, reason: "missing" };
    }
    if (lst.isSymbolicLink() || !lst.isFile()) return { ...base, ok: false, reason: "not_regular_file" };
    if ((lst.mode & 0o022) !== 0) return { ...base, ok: false, reason: "unsafe_mode" };
    let resolvedEntry = entry.path;
    try {
      resolvedEntry = fs.realpathSync(entry.path);
    } catch {}
    if (isPathInside(resolvedEntry, resolvedStateDir) || isPathInside(path.resolve(entry.path), path.resolve(stateDir))) {
      return { ...base, ok: false, reason: "inside_state_dir" };
    }
    try {
      const { sha256: actualSha256, bytes } = hashFileStreamSync(entry.path, { noFollow: true });
      const matched = timingSafeStringEqual(actualSha256, entry.sha256);
      return { ...base, ok: matched, bytes, actualSha256, ...(matched ? {} : { reason: "sha256_mismatch" }) };
    } catch (error) {
      return { ...base, ok: false, reason: error?.code === "NOT_REGULAR_FILE" ? "not_regular_file" : "read_failed" };
    }
  });

  return {
    ok: entries.every((r) => r.ok),
    verifiedCount: entries.filter((r) => r.ok).length,
    totalCount: entries.length,
    entries,
  };
};

const runSinglePackageCheck = ({ pin, tarballs, installDir, stateDir, mock, useCli, alphaclawBin, runners, sideEntries }) => {
  const envValue = buildPackagesEnvValue(pin, tarballs);
  const envSha256 = envValue ? sha256Text(envValue) : null;

  if (typeof runners?.openclawPackageCheck === "function") {
    const res = runners.openclawPackageCheck({ pin, installDir, openclawDir: stateDir, tarballs, envValue });
    return {
      ok: Boolean(res?.ok),
      set: Boolean(tarballs.length),
      pin,
      mode: "custom-runner",
      envSha256,
      ...(res?.reason ? { reason: String(res.reason) } : {}),
      ...(Array.isArray(res?.notChecked) ? { notChecked: res.notChecked } : {}),
    };
  }

  if (mock) {
    if (!envValue) return { ok: true, set: false, pin, mode: "mock", envSha256: null };
    const parsed = parseOpenclawPackagesSetting(envValue);
    const shaAllOk = sideEntries.every((e) => e.ok);
    const ok = parsed.set && parsed.errors.length === 0 && shaAllOk;
    return {
      ok,
      set: true,
      pin,
      mode: "mock",
      envSha256,
      ...(!ok ? { reason: parsed.errors.length ? "invalid_setting" : "tarball_verification_failed" } : {}),
    };
  }

  if (useCli) {
    const childEnv = { ...process.env };
    if (envValue) childEnv[kOpenclawPackagesEnvKey] = envValue;
    else delete childEnv[kOpenclawPackagesEnvKey];
    try {
      const stdout = execFileSync(
        process.execPath,
        [alphaclawBin, "--root-dir", path.dirname(stateDir), "openclaw-package", "check", "--pin", pin, "--json"],
        { encoding: "utf8", env: childEnv, stdio: ["ignore", "pipe", "pipe"] },
      );
      const parsed = JSON.parse(stdout);
      return {
        ok: Boolean(parsed.ok),
        set: Boolean(parsed.set),
        pin,
        mode: "cli",
        envSha256,
        ...(parsed.reason ? { reason: parsed.reason } : {}),
        ...(Array.isArray(parsed.notChecked) ? { notChecked: parsed.notChecked } : {}),
      };
    } catch (error) {
      let parsed = null;
      if (error?.stdout) {
        try {
          parsed = JSON.parse(String(error.stdout));
        } catch {}
      }
      return { ok: false, set: Boolean(envValue), pin, mode: "cli", envSha256, reason: parsed?.reason || "cli_check_failed" };
    }
  }

  const syntheticEnv = envValue ? { [kOpenclawPackagesEnvKey]: envValue } : {};
  const result = checkOpenclawPackageSetting({ installDir, openclawDir: stateDir, env: syntheticEnv, pin });
  return {
    ok: Boolean(result.ok),
    set: Boolean(result.set),
    pin,
    mode: "in-process",
    envSha256,
    ...(result.reason ? { reason: result.reason } : {}),
    ...(Array.isArray(result.notChecked) ? { notChecked: result.notChecked } : {}),
  };
};

export const checkOpenclawPackages = ({ tuple, mock = false, useCli = false, alphaclawBin = kDefaultAlphaclawBin, runners = null, tarballCheck = null }) => {
  const entries = tarballCheck?.entries || [];
  const prior = runSinglePackageCheck({
    pin: tuple.priorPin,
    tarballs: tuple.priorTarballs,
    installDir: tuple.installDir,
    stateDir: tuple.stateDir,
    mock,
    useCli,
    alphaclawBin,
    runners,
    sideEntries: entries.filter((e) => e.side === "prior"),
  });
  const target = runSinglePackageCheck({
    pin: tuple.targetPin,
    tarballs: tuple.targetTarballs,
    installDir: tuple.installDir,
    stateDir: tuple.stateDir,
    mock,
    useCli,
    alphaclawBin,
    runners,
    sideEntries: entries.filter((e) => e.side === "target"),
  });
  return { ok: prior.ok && target.ok, prior, target };
};

const inspectSqliteReadOnly = (dbPath, role, extra = {}) => {
  if (!fs.existsSync(dbPath)) {
    return { ...extra, role, exists: false, userVersion: null, quickCheckOk: false, ok: false, errorCode: "missing" };
  }
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec(`PRAGMA busy_timeout = ${kSqliteBusyTimeoutMs}; PRAGMA query_only = ON;`);
    const uvRow = db.prepare("PRAGMA user_version").get();
    const rawVersion = uvRow ? Object.values(uvRow)[0] : null;
    const userVersion = Number.isInteger(Number(rawVersion)) ? Number(rawVersion) : null;
    const qcRows = db.prepare("PRAGMA quick_check").all();
    const quickCheckOk = Array.isArray(qcRows) && qcRows.length === 1 && Object.values(qcRows[0] || {})[0] === "ok";
    const ok = quickCheckOk && userVersion !== null && userVersion >= 0;
    return { ...extra, role, exists: true, userVersion, quickCheckOk, ok, ...(ok ? {} : { errorCode: quickCheckOk ? "invalid_user_version" : "quick_check_failed" }) };
  } catch {
    // Emit only a static boolean/code — never raw SQLite error prose or row fragments.
    return { ...extra, role, exists: true, userVersion: null, quickCheckOk: false, ok: false, errorCode: "sqlite_read_failed" };
  } finally {
    if (db) {
      try {
        db.close();
      } catch {}
    }
  }
};

export const checkSqliteIntegrity = ({ stateDir, expectedSchemas = null, mode }) => {
  const stateDb = inspectSqliteReadOnly(path.join(stateDir, "state", "openclaw.sqlite"), "state", { relativePath: "state/openclaw.sqlite" });
  const agentDbs = [];
  const agentsRoot = path.join(stateDir, "agents");
  if (fs.existsSync(agentsRoot)) {
    let dirEntries = [];
    try {
      dirEntries = fs.readdirSync(agentsRoot, { withFileTypes: true });
    } catch {}
    for (const agentId of dirEntries.filter((e) => e.isDirectory()).map((e) => e.name).sort((a, b) => a.localeCompare(b))) {
      const candidate = path.join(agentsRoot, agentId, "agent", "openclaw-agent.sqlite");
      if (fs.existsSync(candidate)) {
        agentDbs.push(inspectSqliteReadOnly(candidate, "agent", { agentId, relativePath: `agents/${agentId}/agent/openclaw-agent.sqlite` }));
      }
    }
  }

  const schemaErrors = [];
  const priorState = expectedSchemas?.prior?.state;
  const priorAgent = expectedSchemas?.prior?.agent;
  const targetState = expectedSchemas?.target?.state;
  const targetAgent = expectedSchemas?.target?.agent;

  if (priorState != null && stateDb.userVersion !== priorState) {
    schemaErrors.push(`state_user_version_mismatch:expected=${priorState},actual=${stateDb.userVersion}`);
  }
  if (priorAgent != null) {
    if (agentDbs.length === 0) schemaErrors.push("no_agent_databases_found");
    for (const db of agentDbs) {
      if (db.userVersion !== priorAgent) schemaErrors.push(`agent_user_version_mismatch:${db.agentId}:expected=${priorAgent},actual=${db.userVersion}`);
    }
  }
  if (priorState != null && targetState != null && targetState < priorState) schemaErrors.push("target_state_schema_below_prior");
  if (priorAgent != null && targetAgent != null && targetAgent < priorAgent) schemaErrors.push("target_agent_schema_below_prior");

  const schemaAdvances =
    (priorState != null && targetState != null && targetState > priorState) ||
    (priorAgent != null && targetAgent != null && targetAgent > priorAgent);
  if (mode === "schema-neutral" && schemaAdvances) schemaErrors.push("schema_advance_in_schema_neutral_mode");

  const allQuickCheckOk = stateDb.quickCheckOk && agentDbs.every((db) => db.quickCheckOk);
  const allUserVersionsValid = stateDb.ok && agentDbs.every((db) => db.ok) && schemaErrors.length === 0;
  return {
    ok: allQuickCheckOk && allUserVersionsValid,
    stateDb,
    agentDbs,
    allQuickCheckOk,
    allUserVersionsValid,
    oneWayRollbackRequiresSnapshot: mode === "one-way",
    schemaAdvances,
    schemaErrors,
  };
};

const isTargetOrAncestorWritable = (dirPath) => {
  let current = path.resolve(dirPath);
  while (true) {
    if (fs.existsSync(current)) {
      try {
        fs.accessSync(current, fs.constants.W_OK);
        return true;
      } catch {
        return false;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
};

export const checkPreUpgradeConfigSnapshot = ({
  stateDir,
  managedDir,
  priorPin,
  targetPin,
  dryRun = true,
  ensureSnapshot = false,
  requireExistingSnapshot = false,
}) => {
  const configPath = path.join(stateDir, "openclaw.json");
  const recordPath = path.join(managedDir, kBootMigrationFileName);
  const snapshotPath = path.join(managedDir, `openclaw.json.pre-${targetPin}`);
  let liveConfigSha256 = null;
  let liveLastTouchedVersion = null;
  let completedForVersion = null;

  const fail = (status, reason) => ({
    ok: false,
    status,
    reason,
    liveConfigSha256,
    liveLastTouchedVersion,
    completedForVersion,
    snapshotPath,
  });

  if (!fs.existsSync(configPath)) return fail("missing_live_config", "openclaw.json does not exist in stateDir");
  let liveBytes;
  try {
    liveBytes = fs.readFileSync(configPath);
  } catch {
    return fail("live_config_unreadable", "could not read openclaw.json");
  }
  if (!liveBytes.length) return fail("live_config_empty", "openclaw.json is empty");

  liveConfigSha256 = sha256Buffer(liveBytes);
  const parsedLive = readOpenclawConfig({ openclawDir: stateDir, fallback: null });
  liveLastTouchedVersion =
    typeof parsedLive?.meta?.lastTouchedVersion === "string" ? parsedLive.meta.lastTouchedVersion.trim() : null;

  if (!dryRun && ensureSnapshot) {
    const ensured = ensureVerifiedPreUpgradeConfig({
      managedDir,
      openclawDir: stateDir,
      installedVersion: targetPin,
      logger: { log() {}, warn() {} },
    });
    if (!ensured.ok) return fail("ensure_snapshot_failed", ensured.reason || "snapshot_unverified");
  }

  let record = {};
  if (fs.existsSync(recordPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(recordPath, "utf8"));
      if (!isPlainObject(parsed)) return fail("migration_record_unreadable", "openclaw-boot-migration.json is not a JSON object");
      record = parsed;
    } catch {
      return fail("migration_record_unreadable", "openclaw-boot-migration.json is unreadable");
    }
  }

  completedForVersion =
    typeof record.completedForVersion === "string" && record.completedForVersion.trim()
      ? record.completedForVersion.trim()
      : null;
  const kept = isPlainObject(record.preUpgradeConfig) ? record.preUpgradeConfig : null;
  const snapshotExists = fs.existsSync(snapshotPath);
  const receiptTargetsPin = kept?.toVersion === targetPin || kept?.path === snapshotPath;

  if (snapshotExists || receiptTargetsPin) {
    if (!kept || !snapshotExists) return fail("snapshot_invalid", snapshotExists ? "receipt_missing" : "snapshot_file_missing");
    let lst;
    try {
      lst = fs.lstatSync(snapshotPath);
    } catch {
      return fail("snapshot_invalid", "snapshot_stat_failed");
    }
    if (lst.isSymbolicLink() || !lst.isFile()) return fail("snapshot_invalid", "symlink_rejected");
    if ((lst.mode & 0o077) !== 0) return fail("snapshot_invalid", "mode_unsafe");
    if (kept.path !== snapshotPath) return fail("snapshot_invalid", "path_mismatch");
    if (kept.toVersion && kept.toVersion !== targetPin) return fail("snapshot_invalid", "version_mismatch");
    if (kept.fromVersion && priorPin && kept.fromVersion !== priorPin) return fail("snapshot_invalid", "from_version_mismatch");
    if (typeof record.at === "number" && typeof kept.at === "number" && kept.at < record.at) return fail("snapshot_invalid", "snapshot_stale");

    const snapBytes = fs.readFileSync(snapshotPath);
    const snapSha = sha256Buffer(snapBytes);
    const receiptSha = typeof kept.sha256 === "string" ? kept.sha256.toLowerCase() : "";
    if (!snapBytes.length || !kSha256Pattern.test(receiptSha) || !timingSafeStringEqual(snapSha, receiptSha)) {
      return fail("snapshot_invalid", "sha256_mismatch");
    }
    return {
      ok: true,
      status: "verified",
      liveConfigSha256,
      liveLastTouchedVersion,
      completedForVersion,
      snapshotPath,
      snapshotSha256: snapSha,
      snapshotBytes: snapBytes.length,
    };
  }

  if (compareVersionParts(targetPin, priorPin) > 0 && liveLastTouchedVersion === targetPin) {
    return fail("unverified_after_stamp", `openclaw.json is already stamped by ${targetPin} without a verified pre-upgrade snapshot`);
  }
  if (requireExistingSnapshot) return fail("missing_snapshot", `required pre-upgrade snapshot ${path.basename(snapshotPath)} not found`);
  if (!isTargetOrAncestorWritable(managedDir)) return fail("managed_dir_not_writable", "managedDir is not writable for pre-upgrade snapshot capture");

  return {
    ok: true,
    status: "ready_to_capture",
    liveConfigSha256,
    liveLastTouchedVersion,
    completedForVersion,
    snapshotPath,
  };
};

export class SwapGuardError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "SwapGuardError";
    this.code = code;
  }
}

export const assertSwapTargetSafe = ({ targetPath, stagingParentDir = null, fsModule = fs }) => {
  if (!targetPath || !path.isAbsolute(targetPath)) {
    throw new SwapGuardError("INVALID_SWAP_TARGET", "targetPath must be an absolute path");
  }
  let targetLstat;
  try {
    targetLstat = fsModule.lstatSync(targetPath);
  } catch {
    throw new SwapGuardError("SWAP_TARGET_MISSING", "swap target does not exist");
  }
  if (targetLstat.isSymbolicLink()) {
    throw new SwapGuardError("LEXICAL_SYMLINK_SWAP_FORBIDDEN", "refusing atomic swap against a lexical symlink; resolve realpath first");
  }
  const normalizedTarget = path.resolve(targetPath);
  const resolvedTarget = fsModule.realpathSync(normalizedTarget);
  if (resolvedTarget !== normalizedTarget) {
    throw new SwapGuardError("LEXICAL_SYMLINK_SWAP_FORBIDDEN", "refusing atomic swap against an aliased path containing a symlink component");
  }
  const targetStat = fsModule.statSync(resolvedTarget);
  if (!targetStat.isDirectory()) throw new SwapGuardError("SWAP_TARGET_NOT_DIRECTORY", "swap target is not a directory");

  const targetParent = path.dirname(resolvedTarget);
  if (targetParent === resolvedTarget) throw new SwapGuardError("MOUNTPOINT_SWAP_FORBIDDEN", "cannot swap filesystem root");
  if (targetStat.dev !== fsModule.statSync(targetParent).dev) {
    throw new SwapGuardError("MOUNTPOINT_SWAP_FORBIDDEN", "swap target is a mountpoint (st_dev differs from parent directory)");
  }

  const resolvedStagingParent = fsModule.realpathSync(stagingParentDir || targetParent);
  const stagingStat = fsModule.statSync(resolvedStagingParent);
  if (!stagingStat.isDirectory()) throw new SwapGuardError("STAGING_PARENT_NOT_DIRECTORY", "stagingParentDir is not a directory");
  if (stagingStat.dev !== targetStat.dev) {
    throw new SwapGuardError("CROSS_DEVICE_SWAP_FORBIDDEN", "stagingParentDir is on a different device (st_dev mismatch; rename(2) would fail EXDEV)");
  }
  try {
    fsModule.accessSync(resolvedStagingParent, fs.constants.W_OK);
  } catch {
    throw new SwapGuardError("STAGING_PARENT_NOT_WRITABLE", "stagingParentDir is not writable");
  }

  return { resolvedTarget, resolvedStagingParent, stDev: String(targetStat.dev) };
};

export const checkSwapGuard = ({ stateDir, stagingParentDir = null, targetPin, fsModule = fs }) => {
  const lexicalPath = path.resolve(stateDir);
  let lexicalLstat;
  try {
    lexicalLstat = fsModule.lstatSync(lexicalPath);
  } catch {
    return { ok: false, reason: "state_dir_missing", lexicalPath, resolvedPath: null, isSymlink: false, isMountpoint: false, sameStDev: false, stagingParentWritable: false, lexicalPathSwapRejected: false };
  }
  const isSymlink = lexicalLstat.isSymbolicLink();
  let resolvedPath;
  try {
    resolvedPath = fsModule.realpathSync(lexicalPath);
  } catch {
    return { ok: false, reason: "realpath_failed", lexicalPath, resolvedPath: null, isSymlink, isMountpoint: false, sameStDev: false, stagingParentWritable: false, lexicalPathSwapRejected: false };
  }

  const isAliased = isSymlink || resolvedPath !== lexicalPath;
  let lexicalPathSwapRejected = true;
  if (isAliased) {
    try {
      assertSwapTargetSafe({ targetPath: lexicalPath, stagingParentDir, fsModule });
      lexicalPathSwapRejected = false;
    } catch (error) {
      lexicalPathSwapRejected = error?.code === "LEXICAL_SYMLINK_SWAP_FORBIDDEN";
    }
  }

  try {
    const safe = assertSwapTargetSafe({ targetPath: resolvedPath, stagingParentDir, fsModule });
    return {
      ok: lexicalPathSwapRejected,
      lexicalPath,
      resolvedPath: safe.resolvedTarget,
      stagingParent: safe.resolvedStagingParent,
      stDev: safe.stDev,
      isSymlink,
      isAliased,
      isMountpoint: false,
      sameStDev: true,
      stagingParentWritable: true,
      lexicalPathSwapRejected,
      plannedFailedAsidePrefix: `.failed-${targetPin}-`,
    };
  } catch (error) {
    const code = error?.code || "SWAP_GUARD_FAILED";
    return {
      ok: false,
      reason: code,
      lexicalPath,
      resolvedPath,
      isSymlink,
      isAliased,
      isMountpoint: code === "MOUNTPOINT_SWAP_FORBIDDEN",
      sameStDev: code !== "CROSS_DEVICE_SWAP_FORBIDDEN" && code !== "MOUNTPOINT_SWAP_FORBIDDEN",
      stagingParentWritable: code !== "STAGING_PARENT_NOT_WRITABLE",
      lexicalPathSwapRejected,
    };
  }
};

export const hashDirectoryFresh = (rootDir) => {
  const resolvedRoot = fs.realpathSync(rootDir);
  if (!fs.statSync(resolvedRoot).isDirectory()) throw new Error("workspace_not_directory");

  const entries = [];
  const stack = [resolvedRoot];
  let fileCount = 0;
  let totalBytes = 0;

  while (stack.length > 0) {
    const current = stack.pop();
    const names = fs.readdirSync(current).sort((a, b) => a.localeCompare(b));
    const subdirs = [];
    for (const name of names) {
      if (kIgnoredWorkspaceDirs.has(name)) continue;
      const abs = path.join(current, name);
      const rel = path.relative(resolvedRoot, abs).split(path.sep).join("/");
      const lst = fs.lstatSync(abs);
      if (lst.isDirectory()) subdirs.push(abs);
      else if (lst.isSymbolicLink()) {
        entries.push(`L:${rel}:${fs.readlinkSync(abs)}`);
        fileCount += 1;
      } else if (lst.isFile()) {
        const { sha256, bytes } = hashFileStreamSync(abs, { noFollow: true });
        entries.push(`F:${rel}:${bytes}:${sha256}`);
        fileCount += 1;
        totalBytes += bytes;
      }
    }
    for (let i = subdirs.length - 1; i >= 0; i -= 1) stack.push(subdirs[i]);
  }

  entries.sort((a, b) => a.localeCompare(b));
  const treeHash = crypto.createHash("sha256");
  for (const line of entries) {
    treeHash.update(line);
    treeHash.update("\n");
  }
  return { resolvedDir: resolvedRoot, fileCount, totalBytes, sha256: treeHash.digest("hex") };
};

export const checkWorkspaceHash = ({
  stateDir,
  workspaceDir = null,
  compareWorkspaceDir = null,
  expectedWorkspaceSha256 = null,
  allowEmptyWorkspace = false,
}) => {
  let targetWorkspace = workspaceDir;
  if (!targetWorkspace) {
    const cfg = readOpenclawConfig({ openclawDir: stateDir, fallback: null });
    const configured = cfg?.agents?.defaults?.workspace;
    targetWorkspace = typeof configured === "string" && path.isAbsolute(configured.trim()) ? configured.trim() : path.join(stateDir, "workspace");
  }

  let resolvedStateDir = path.resolve(stateDir);
  try {
    resolvedStateDir = fs.realpathSync(stateDir);
  } catch {}

  if (!fs.existsSync(targetWorkspace)) {
    return { ok: false, reason: "workspace_missing", workspaceDir: targetWorkspace, resolvedWorkspaceDir: null, isExternal: !isPathInside(path.resolve(targetWorkspace), resolvedStateDir), fileCount: 0, totalBytes: 0, sha256: null, nonEmpty: false, hashMatched: false };
  }

  let fresh;
  try {
    fresh = hashDirectoryFresh(targetWorkspace);
  } catch {
    return { ok: false, reason: "workspace_hash_failed", workspaceDir: targetWorkspace, resolvedWorkspaceDir: null, isExternal: !isPathInside(path.resolve(targetWorkspace), resolvedStateDir), fileCount: 0, totalBytes: 0, sha256: null, nonEmpty: false, hashMatched: false };
  }

  const isExternal = !isPathInside(fresh.resolvedDir, resolvedStateDir);
  const nonEmpty = allowEmptyWorkspace ? true : fresh.fileCount > 0;
  let hashMatched = true;
  let reason = nonEmpty ? null : "workspace_empty";
  let compareSha256 = null;

  if (expectedWorkspaceSha256 && !timingSafeStringEqual(fresh.sha256, expectedWorkspaceSha256)) {
    hashMatched = false;
    reason = reason || "expected_sha256_mismatch";
  }
  if (compareWorkspaceDir) {
    if (!fs.existsSync(compareWorkspaceDir)) {
      hashMatched = false;
      reason = reason || "compare_workspace_missing";
    } else {
      try {
        const cmp = hashDirectoryFresh(compareWorkspaceDir);
        compareSha256 = cmp.sha256;
        if (!timingSafeStringEqual(fresh.sha256, cmp.sha256)) {
          hashMatched = false;
          reason = reason || "compare_workspace_hash_mismatch";
        }
      } catch {
        hashMatched = false;
        reason = reason || "compare_workspace_hash_failed";
      }
    }
  }

  return {
    ok: nonEmpty && hashMatched,
    ...(reason ? { reason } : {}),
    workspaceDir: targetWorkspace,
    resolvedWorkspaceDir: fresh.resolvedDir,
    isExternal,
    fileCount: fresh.fileCount,
    totalBytes: fresh.totalBytes,
    sha256: fresh.sha256,
    ...(expectedWorkspaceSha256 ? { expectedSha256: expectedWorkspaceSha256 } : {}),
    ...(compareWorkspaceDir ? { compareWorkspaceDir, compareSha256 } : {}),
    nonEmpty,
    hashMatched,
  };
};

const measureSync = (fn) => {
  const start = performance.now();
  return { value: fn(), durationMs: roundMs(start) };
};

export const rehearseOpenclawPin = (rawTuple, options = {}) => {
  const { dryRun = false, mock = false, useCli = false, ensureSnapshot = false, alphaclawBin = kDefaultAlphaclawBin, runners = null, fsModule = fs } = options;
  const totalStart = performance.now();
  const startedAt = new Date().toISOString();

  const validation = validateTuple(rawTuple);
  if (!validation.ok) {
    return {
      schemaVersion: kReceiptSchemaVersion,
      ok: false,
      dryRun: Boolean(dryRun),
      mock: Boolean(mock),
      mode: typeof rawTuple?.mode === "string" ? rawTuple.mode : null,
      pins: {
        prior: typeof rawTuple?.priorPin === "string" ? rawTuple.priorPin : null,
        target: typeof rawTuple?.targetPin === "string" ? rawTuple.targetPin : null,
      },
      tupleSha256: null,
      startedAt,
      finishedAt: new Date().toISOString(),
      timings: { totalMs: roundMs(totalStart) },
      checks: { tuple: { ok: false, errors: validation.errors } },
      invariants: {
        tuple_valid: false,
        tarballs_verified: false,
        package_check_passed: false,
        sqlite_quick_check_passed: false,
        sqlite_user_versions_valid: false,
        pre_upgrade_snapshot_safe: false,
        swap_realpath_resolved: false,
        swap_same_st_dev: false,
        swap_non_mountpoint: false,
        swap_rejects_lexical_symlink: false,
        workspace_non_empty: false,
        workspace_hash_matched: false,
        one_way_rollback_guard_ready: false,
      },
      failures: validation.errors.map((e) => `tuple:${e}`),
    };
  }

  const { tuple, tupleSha256 } = validation;
  const tarballStep = measureSync(() => verifyTarballsSha256(tuple));
  const packageStep = measureSync(() => checkOpenclawPackages({ tuple, mock, useCli, alphaclawBin, runners, tarballCheck: tarballStep.value }));
  const sqliteStep = measureSync(() => checkSqliteIntegrity(tuple));
  const snapshotStep = measureSync(() => checkPreUpgradeConfigSnapshot({ ...tuple, dryRun, ensureSnapshot }));
  const swapStep = measureSync(() => checkSwapGuard({ ...tuple, fsModule }));
  const workspaceStep = measureSync(() => checkWorkspaceHash(tuple));

  const checks = {
    tuple: { ok: true, mode: tuple.mode, priorPin: tuple.priorPin, targetPin: tuple.targetPin },
    tarball_sha256: tarballStep.value,
    openclaw_package_check: packageStep.value,
    sqlite_integrity: sqliteStep.value,
    pre_upgrade_config_snapshot: snapshotStep.value,
    swap_guard: swapStep.value,
    workspace_hash: workspaceStep.value,
  };

  const invariants = {
    tuple_valid: true,
    tarballs_verified: tarballStep.value.ok,
    package_check_passed: packageStep.value.ok,
    sqlite_quick_check_passed: sqliteStep.value.allQuickCheckOk,
    sqlite_user_versions_valid: sqliteStep.value.allUserVersionsValid,
    pre_upgrade_snapshot_safe: snapshotStep.value.ok,
    swap_realpath_resolved: Boolean(swapStep.value.resolvedPath),
    swap_same_st_dev: Boolean(swapStep.value.sameStDev),
    swap_non_mountpoint: !swapStep.value.isMountpoint,
    swap_rejects_lexical_symlink: Boolean(swapStep.value.lexicalPathSwapRejected),
    workspace_non_empty: Boolean(workspaceStep.value.nonEmpty),
    workspace_hash_matched: Boolean(workspaceStep.value.hashMatched),
    one_way_rollback_guard_ready:
      tuple.mode === "one-way"
        ? Boolean(swapStep.value.ok && snapshotStep.value.ok && sqliteStep.value.ok && packageStep.value.prior.ok)
        : true,
  };

  const failures = Object.entries(checks)
    .filter(([, result]) => !result.ok)
    .map(([name]) => name);

  return {
    schemaVersion: kReceiptSchemaVersion,
    ok: failures.length === 0 && Object.values(invariants).every(Boolean),
    dryRun: Boolean(dryRun),
    mock: Boolean(mock),
    mode: tuple.mode,
    pins: { prior: tuple.priorPin, target: tuple.targetPin },
    tupleSha256,
    startedAt,
    finishedAt: new Date().toISOString(),
    timings: {
      totalMs: roundMs(totalStart),
      tarballSha256Ms: tarballStep.durationMs,
      openclawPackageCheckMs: packageStep.durationMs,
      sqliteIntegrityMs: sqliteStep.durationMs,
      preUpgradeConfigSnapshotMs: snapshotStep.durationMs,
      swapGuardMs: swapStep.durationMs,
      workspaceHashMs: workspaceStep.durationMs,
    },
    checks,
    invariants,
    failures,
  };
};

export const parseCliArgs = (argv) => {
  const args = { tuplePath: null, outPath: null, dryRun: false, mock: false, useCli: false, ensureSnapshot: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--help" || token === "-h") args.help = true;
    else if (token === "--dry-run") args.dryRun = true;
    else if (token === "--mock") args.mock = true;
    else if (token === "--use-cli") args.useCli = true;
    else if (token === "--ensure-snapshot") args.ensureSnapshot = true;
    else if (token === "--tuple") { args.tuplePath = argv[i + 1] || null; i += 1; }
    else if (token.startsWith("--tuple=")) args.tuplePath = token.slice("--tuple=".length) || null;
    else if (token === "--out") { args.outPath = argv[i + 1] || null; i += 1; }
    else if (token.startsWith("--out=")) args.outPath = token.slice("--out=".length) || null;
    else return { error: `Unknown argument: ${token}` };
  }
  return args;
};

const kUsageText = [
  "Usage: node scripts/dev/rehearse-openclaw-pin.mjs --tuple <path|-> [options]",
  "",
  "Options:",
  "  --tuple <path|->     JSON candidate tuple file path, or '-' for stdin (required)",
  "  --dry-run            Read-only preflight; never writes snapshots or mutates state",
  "  --mock               Mock openclaw-package unpack check while still running local checks",
  "  --use-cli            Invoke bin/alphaclaw.js openclaw-package check as a subprocess",
  "  --ensure-snapshot    Create verified 0600 pre-upgrade openclaw.json snapshot (ignored in --dry-run)",
  "  --out <path>         Write structured JSON receipt to file in addition to stdout",
  "  --help, -h           Show this usage message",
].join("\n");

export const main = (argv = process.argv.slice(2)) => {
  const parsed = parseCliArgs(argv);
  if (parsed.error) {
    process.stderr.write(`${parsed.error}\n${kUsageText}\n`);
    return 2;
  }
  if (parsed.help) {
    process.stdout.write(`${kUsageText}\n`);
    return 0;
  }
  if (!parsed.tuplePath) {
    process.stderr.write(`Missing required --tuple <path|->\n${kUsageText}\n`);
    return 2;
  }

  let rawJson;
  try {
    rawJson = parsed.tuplePath === "-" ? fs.readFileSync(0, "utf8") : fs.readFileSync(parsed.tuplePath, "utf8");
  } catch (error) {
    process.stderr.write(`Could not read tuple: ${error?.message || "read_error"}\n`);
    return 2;
  }

  let rawTuple;
  try {
    rawTuple = JSON.parse(rawJson);
  } catch {
    process.stderr.write("Tuple input is not valid JSON\n");
    return 2;
  }

  const receipt = rehearseOpenclawPin(rawTuple, parsed);
  const serialized = `${JSON.stringify(receipt, null, 2)}\n`;
  if (parsed.outPath) {
    const outDir = path.dirname(path.resolve(parsed.outPath));
    fs.mkdirSync(outDir, { recursive: true });
    const tmpOut = `${parsed.outPath}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmpOut, serialized, { mode: 0o600 });
    fs.renameSync(tmpOut, parsed.outPath);
  }
  process.stdout.write(serialized);
  return receipt.ok ? 0 : 1;
};

if (process.argv[1] && path.resolve(process.argv[1]) === kScriptFile) {
  process.exit(main());
}
