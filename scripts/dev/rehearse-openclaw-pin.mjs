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
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const tar = require("tar");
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
const { writeFileAtomic } = require("../../lib/server/utils/safe-file");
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
const kMaxPackageBytes = 1024 * 1024 * 1024;
const kSqliteBusyTimeoutMs = 2000;
const kCliCheckTimeoutMs = 60 * 1000;
const kIgnoredWorkspaceDirs = new Set([".git", "node_modules"]);
const kTarballRoles = new Set(["core", "codex"]);
const kForbiddenPathChars = /[,\r\n\0]/;

const isPlainObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const sha256Text = (v) => crypto.createHash("sha256").update(String(v), "utf8").digest("hex");
const sha256Buffer = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
const roundMs = (start) => Math.round((performance.now() - start) * 100) / 100;
const compareCodeUnits = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const isPathInside = (candidate, parentDir) =>
  Boolean(candidate && parentDir) && (candidate === parentDir || candidate.startsWith(parentDir + path.sep));

const resolveGatewayHomeDir = (stateDir) => {
  if (typeof process.env.OPENCLAW_HOME === "string" && process.env.OPENCLAW_HOME.trim()) {
    return path.resolve(process.env.OPENCLAW_HOME.trim());
  }
  if (stateDir) {
    const parent = path.dirname(path.resolve(stateDir));
    if (parent && parent !== path.parse(parent).root) return parent;
  }
  return os.homedir();
};

const expandHomePath = (rawPath, homeDir = null) => {
  if (typeof rawPath !== "string") return "";
  const trimmed = rawPath.trim();
  const baseHome = homeDir || os.homedir();
  if (trimmed === "~") return baseHome;
  if (trimmed.startsWith("~/")) return path.join(baseHome, trimmed.slice(2));
  return trimmed;
};

const isSafeAgentId = (id) =>
  typeof id === "string" &&
  id.length > 0 &&
  id !== "__proto__" &&
  id !== "constructor" &&
  id !== "prototype" &&
  id !== "." &&
  id !== ".." &&
  !id.includes("/") &&
  !id.includes("\\") &&
  !id.includes("..") &&
  !/[\r\n\0]/.test(id);

const projectSafeAgentLayout = (parsedConfig) => {
  if (!isPlainObject(parsedConfig?.agents)) return null;
  const agents = {};
  if (typeof parsedConfig.agents.ownership === "string") agents.ownership = parsedConfig.agents.ownership;
  if (isPlainObject(parsedConfig.agents.defaults)) {
    const defaults = {};
    if (typeof parsedConfig.agents.defaults.workspace === "string") {
      defaults.workspace = parsedConfig.agents.defaults.workspace;
    }
    if (isPlainObject(parsedConfig.agents.defaults.systemAgent) && typeof parsedConfig.agents.defaults.systemAgent.agentId === "string") {
      defaults.systemAgent = { agentId: parsedConfig.agents.defaults.systemAgent.agentId };
    }
    if (Object.keys(defaults).length > 0) agents.defaults = defaults;
  }
  if (isPlainObject(parsedConfig.agents.entries)) {
    const entries = {};
    for (const [id, entry] of Object.entries(parsedConfig.agents.entries)) {
      if (id === "__proto__" || id === "constructor" || id === "prototype") continue;
      entries[id] = {
        ...(typeof entry?.workspace === "string" ? { workspace: entry.workspace } : {}),
        ...(typeof entry?.agentDir === "string" ? { agentDir: entry.agentDir } : {}),
      };
    }
    agents.entries = entries;
  }
  if (Array.isArray(parsedConfig.agents.list)) {
    agents.list = parsedConfig.agents.list
      .filter((entry) => isPlainObject(entry))
      .map((entry) => ({
        ...(typeof entry.id === "string" ? { id: entry.id } : {}),
        ...(typeof entry.workspace === "string" ? { workspace: entry.workspace } : {}),
        ...(typeof entry.agentDir === "string" ? { agentDir: entry.agentDir } : {}),
      }));
  }
  return { agents };
};

// Minimal JSON5-to-JSON normalizer (// and /* */ comments, trailing commas, unquoted keys)
// so openclaw.json files edited with JSON5 syntax parse cleanly without falling back to null.
export const parseOpenclawJson5 = (rawText) => {
  const text = String(rawText ?? "");
  try {
    const parsed = JSON.parse(text);
    return isPlainObject(parsed) ? { ok: true, value: parsed } : { ok: false, value: null };
  } catch {}

  // Pass 1: strip comments outside string literals
  let stripped = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let str = '"';
      i += 1;
      while (i < text.length) {
        const c = text[i];
        if (c === "\\" && i + 1 < text.length) {
          const next = text[i + 1];
          if (quote === "'" && next === "'") str += "'";
          else str += c + next;
          i += 2;
          continue;
        }
        if (c === quote) {
          i += 1;
          break;
        }
        if (quote === "'" && c === '"') str += '\\"';
        else str += c;
        i += 1;
      }
      str += '"';
      stripped += str;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      i += 2;
      while (i < text.length && text[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end < 0) return { ok: false, value: null };
      i = end + 2;
      continue;
    }
    stripped += ch;
    i += 1;
  }

  // Pass 2: quote unquoted object keys & drop trailing commas outside strings
  let out = "";
  let prevToken = "";
  let idx = 0;
  while (idx < stripped.length) {
    const ch = stripped[idx];
    if (ch === '"') {
      let j = idx + 1;
      while (j < stripped.length) {
        if (stripped[j] === "\\") { j += 2; continue; }
        if (stripped[j] === '"') { j += 1; break; }
        j += 1;
      }
      out += stripped.slice(idx, j);
      prevToken = '"';
      idx = j;
      continue;
    }
    if (/\s/.test(ch)) {
      out += ch;
      idx += 1;
      continue;
    }
    if (ch === ",") {
      let k = idx + 1;
      while (k < stripped.length && /\s/.test(stripped[k])) k += 1;
      if (stripped[k] === "}" || stripped[k] === "]") {
        idx += 1;
        continue;
      }
      out += ch;
      prevToken = ",";
      idx += 1;
      continue;
    }
    if ((prevToken === "{" || prevToken === ",") && /[A-Za-z_$]/.test(ch)) {
      let j = idx + 1;
      while (j < stripped.length && /[A-Za-z0-9_$]/.test(stripped[j])) j += 1;
      let k = j;
      while (k < stripped.length && /\s/.test(stripped[k])) k += 1;
      const ident = stripped.slice(idx, j);
      if (stripped[k] === ":") {
        out += JSON.stringify(ident);
        prevToken = '"';
      } else {
        out += ident;
        prevToken = "v";
      }
      idx = j;
      continue;
    }
    out += ch;
    prevToken = ch;
    idx += 1;
  }

  try {
    const parsed = JSON.parse(out);
    return isPlainObject(parsed) ? { ok: true, value: parsed } : { ok: false, value: null };
  } catch {
    return { ok: false, value: null };
  }
};

const hashFileStreamSync = (filePath, { noFollow = false, maxBytes = Infinity } = {}) => {
  const flags = fs.constants.O_RDONLY | (noFollow && fs.constants.O_NOFOLLOW ? fs.constants.O_NOFOLLOW : 0);
  const fd = fs.openSync(filePath, flags);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      const err = new Error("not_regular_file");
      err.code = "NOT_REGULAR_FILE";
      throw err;
    }
    if (stat.size > maxBytes) {
      const err = new Error("too_large");
      err.code = "TOO_LARGE";
      throw err;
    }
    const hash = crypto.createHash("sha256");
    const chunk = Buffer.allocUnsafe(Math.min(kHashChunkBytes, Math.max(stat.size, 1)));
    let bytes = 0;
    while (true) {
      const n = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (n <= 0) break;
      bytes += n;
      if (bytes > maxBytes) {
        const err = new Error("too_large");
        err.code = "TOO_LARGE";
        throw err;
      }
      hash.update(chunk.subarray(0, n));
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
  for (const key of Object.keys(value).sort(compareCodeUnits)) {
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
    if (
      !filePath ||
      !path.isAbsolute(filePath) ||
      kForbiddenPathChars.test(filePath) ||
      path.posix.normalize(filePath) !== filePath
    ) {
      errors.push(`${label}.path must be a normalized absolute path without commas or newlines`);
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
  return normalized.sort((a, b) => compareCodeUnits(a.role, b.role));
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

const kKnownTupleKeys = new Set([
  "priorPin",
  "targetPin",
  "priorTarballs",
  "targetTarballs",
  "stateDir",
  "mode",
  "installDir",
  "managedDir",
  "stagingParentDir",
  "workspaceDir",
  "compareWorkspaceDir",
  "rollbackBackupPath",
  "rollbackBackupSha256",
  "expectedWorkspaceSha256",
  "expectedSchemas",
  "requireExistingSnapshot",
  "requireRollbackBackup",
  "allowEmptyWorkspace",
]);

export const validateTuple = (rawTuple) => {
  const errors = [];
  if (!isPlainObject(rawTuple)) {
    return { ok: false, errors: ["tuple must be a JSON object"], tuple: null, tupleSha256: null };
  }
  for (const key of Object.keys(rawTuple)) {
    if (!kKnownTupleKeys.has(key)) errors.push(`unknown tuple key: ${key}`);
  }

  const priorPin = typeof rawTuple.priorPin === "string" ? rawTuple.priorPin.trim() : "";
  const targetPin = typeof rawTuple.targetPin === "string" ? rawTuple.targetPin.trim() : "";
  const mode = typeof rawTuple.mode === "string" ? rawTuple.mode.trim() : "";
  const stateDir = typeof rawTuple.stateDir === "string" ? rawTuple.stateDir.trim() : "";

  if (!kExactVersionPattern.test(priorPin)) errors.push("priorPin must be an exact version such as 2026.12.4");
  if (!kExactVersionPattern.test(targetPin)) errors.push("targetPin must be an exact version such as 2026.12.6");
  if (!kModes.includes(mode)) errors.push(`mode must be one of: ${kModes.join(", ")}`);
  if (!stateDir || !path.isAbsolute(stateDir) || /[\r\n\0]/.test(stateDir)) {
    errors.push("stateDir must be an absolute path without control characters");
  }

  const priorTarballs = normalizeTarballList(rawTuple.priorTarballs, "priorTarballs", errors);
  const targetTarballs = normalizeTarballList(rawTuple.targetTarballs, "targetTarballs", errors);
  const expectedSchemas = validateExpectedSchemas(rawTuple.expectedSchemas, errors);

  const optionalAbsPath = (field) => {
    if (rawTuple[field] == null) return null;
    const val = typeof rawTuple[field] === "string" ? rawTuple[field].trim() : "";
    if (!val || !path.isAbsolute(val) || /[\r\n\0]/.test(val)) {
      errors.push(`${field} must be an absolute path without control characters when provided`);
      return null;
    }
    return val;
  };
  const optionalSha256 = (field) => {
    if (rawTuple[field] == null) return null;
    const val = typeof rawTuple[field] === "string" ? rawTuple[field].trim().toLowerCase() : "";
    if (!kSha256Pattern.test(val)) {
      errors.push(`${field} must be a 64-character hex digest when provided`);
      return null;
    }
    return val;
  };

  const installDir = optionalAbsPath("installDir") || kDefaultRepoRoot;
  // Matches AlphaClaw's kOpenclawManagedDir = path.join(OPENCLAW_DIR, ".alphaclaw")
  const managedDir = optionalAbsPath("managedDir") || (stateDir ? path.join(stateDir, ".alphaclaw") : null);
  const stagingParentDir = optionalAbsPath("stagingParentDir");
  const workspaceDir = optionalAbsPath("workspaceDir");
  const compareWorkspaceDir = optionalAbsPath("compareWorkspaceDir");
  const rollbackBackupPath = optionalAbsPath("rollbackBackupPath");
  const rollbackBackupSha256 = optionalSha256("rollbackBackupSha256");
  const expectedWorkspaceSha256 = optionalSha256("expectedWorkspaceSha256");
  if (rollbackBackupSha256 && !rollbackBackupPath) {
    errors.push("rollbackBackupSha256 requires rollbackBackupPath");
  }

  const optionalBoolean = (field) => {
    if (rawTuple[field] == null) return false;
    if (typeof rawTuple[field] !== "boolean") {
      errors.push(`${field} must be a boolean when provided`);
      return false;
    }
    return rawTuple[field];
  };
  const requireExistingSnapshot = optionalBoolean("requireExistingSnapshot");
  const requireRollbackBackup = optionalBoolean("requireRollbackBackup");
  const allowEmptyWorkspace = optionalBoolean("allowEmptyWorkspace");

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
    rollbackBackupPath,
    rollbackBackupSha256,
    expectedWorkspaceSha256,
    expectedSchemas,
    requireExistingSnapshot,
    requireRollbackBackup,
    allowEmptyWorkspace,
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
      const { sha256: actualSha256, bytes, stat } = hashFileStreamSync(entry.path, { noFollow: true, maxBytes: kMaxPackageBytes });
      if ((stat.mode & 0o022) !== 0) return { ...base, ok: false, reason: "unsafe_mode" };
      const matched = timingSafeStringEqual(actualSha256, entry.sha256);
      return { ...base, ok: matched, bytes, actualSha256, ...(matched ? {} : { reason: "sha256_mismatch" }) };
    } catch (error) {
      const code = error?.code;
      const reason = code === "NOT_REGULAR_FILE" ? "not_regular_file" : code === "TOO_LARGE" ? "too_large" : "read_failed";
      return { ...base, ok: false, reason };
    }
  });

  return {
    ok: entries.every((r) => r.ok),
    verifiedCount: entries.filter((r) => r.ok).length,
    totalCount: entries.length,
    entries,
  };
};

const parseDeclaredSchemaVersions = (sv) => {
  if (sv === undefined) return { present: false, value: null, error: null };
  if (!isPlainObject(sv)) return { present: true, value: null, error: "invalid_declared_schema_versions" };
  if (
    !Number.isSafeInteger(sv.state) ||
    sv.state < 0 ||
    !Number.isSafeInteger(sv.agent) ||
    sv.agent < 0
  ) {
    return { present: true, value: null, error: "invalid_declared_schema_versions" };
  }
  const normalized = {};
  for (const [key, val] of Object.entries(sv)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
    if (!Number.isSafeInteger(val) || val < 0) {
      return { present: true, value: null, error: "invalid_declared_schema_versions" };
    }
    normalized[key] = val;
  }
  return { present: true, value: normalized, error: null };
};

const readTarballSchemaVersions = (tarballPath, expectedSha256 = null) => {
  let scratch = null;
  let fd = null;
  try {
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
    fd = fs.openSync(tarballPath, flags);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size <= 0 || st.size > kMaxPackageBytes) {
      return { value: null, error: "tarball_manifest_unreadable" };
    }
    const bytes = Buffer.allocUnsafe(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = fs.readSync(fd, bytes, offset, st.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    fs.closeSync(fd);
    fd = null;
    if (offset !== st.size) return { value: null, error: "tarball_manifest_unreadable" };
    if (expectedSha256 && !timingSafeStringEqual(sha256Buffer(bytes), expectedSha256)) {
      return { value: null, error: "tarball_digest_changed" };
    }
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-rehearse-schema-"));
    fs.chmodSync(scratch, 0o700);
    const verifiedTarball = path.join(scratch, "verified.tgz");
    fs.writeFileSync(verifiedTarball, bytes, { mode: 0o600 });
    tar.extract({
      sync: true,
      file: verifiedTarball,
      cwd: scratch,
      preserveOwner: false,
      filter: (entryPath, entry) =>
        (entry?.type === "File" || entry?.type === "OldFile") &&
        (entryPath === "package/package.json" || entryPath === "./package/package.json"),
    });
    const pkgPath = path.join(scratch, "package", "package.json");
    if (!fs.existsSync(pkgPath)) return { value: null, error: "tarball_manifest_missing" };
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    const parsed = parseDeclaredSchemaVersions(pkg?.openclaw?.schemaVersions);
    return { value: parsed.value, error: parsed.error };
  } catch {
    return { value: null, error: "tarball_manifest_unreadable" };
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
  }
};

const readInstalledStockSchemaVersions = (installDir, pin) => {
  try {
    const pkgPath = path.join(installDir, "node_modules", "openclaw", "package.json");
    if (!fs.existsSync(pkgPath)) return { value: null, error: null };
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    if (pkg?.version !== pin) return { value: null, error: null };
    const parsed = parseDeclaredSchemaVersions(pkg?.openclaw?.schemaVersions);
    return { value: parsed.value, error: parsed.error };
  } catch {
    return { value: null, error: "stock_manifest_unreadable" };
  }
};

const runSinglePackageCheck = ({ pin, tarballs, installDir, stateDir, mock, useCli, alphaclawBin, sideEntries }) => {
  const envValue = buildPackagesEnvValue(pin, tarballs);
  const envSha256 = envValue ? sha256Text(envValue) : null;
  const coreEntry = tarballs.find((t) => t.role === "core") || null;

  if (mock) {
    if (!envValue) return { ok: true, set: false, pin, mode: "mock", envSha256: null, declaredSchemaVersions: null };
    const parsed = parseOpenclawPackagesSetting(envValue);
    const shaAllOk = sideEntries.length === tarballs.length && sideEntries.every((e) => e.ok);
    const ok = parsed.set && parsed.errors.length === 0 && shaAllOk;
    return {
      ok,
      set: true,
      pin,
      mode: "mock",
      envSha256,
      declaredSchemaVersions: null,
      ...(!ok ? { reason: parsed.errors.length ? "invalid_setting" : "tarball_verification_failed" } : {}),
    };
  }

  if (useCli) {
    if (path.basename(stateDir) !== ".openclaw" || path.resolve(installDir) !== path.resolve(kDefaultRepoRoot)) {
      return {
        ok: false,
        set: Boolean(envValue),
        pin,
        mode: "cli",
        envSha256,
        declaredSchemaVersions: null,
        reason: "cli_incompatible_roots",
      };
    }
    const childEnv = { ...process.env };
    delete childEnv.PORT;
    if (envValue) childEnv[kOpenclawPackagesEnvKey] = envValue;
    else delete childEnv[kOpenclawPackagesEnvKey];
    try {
      const stdout = execFileSync(
        process.execPath,
        [alphaclawBin, "--root-dir", path.dirname(stateDir), "openclaw-package", "check", "--pin", pin, "--json"],
        { encoding: "utf8", env: childEnv, timeout: kCliCheckTimeoutMs, stdio: ["ignore", "pipe", "pipe"] },
      );
      const parsed = JSON.parse(stdout);
      const checkOk = Boolean(parsed.ok);
      const schemaMeta = checkOk
        ? (coreEntry ? readTarballSchemaVersions(coreEntry.path, coreEntry.sha256) : readInstalledStockSchemaVersions(installDir, pin))
        : { value: null, error: null };
      const ok = checkOk && !schemaMeta.error;
      const reason = parsed.reason || schemaMeta.error || null;
      return {
        ok,
        set: Boolean(parsed.set),
        pin,
        mode: "cli",
        envSha256,
        declaredSchemaVersions: schemaMeta.value,
        ...(reason ? { reason } : {}),
        ...(Array.isArray(parsed.notChecked) ? { notChecked: parsed.notChecked } : {}),
      };
    } catch (error) {
      let parsed = null;
      if (error?.stdout) {
        try {
          parsed = JSON.parse(String(error.stdout));
        } catch {}
      }
      return {
        ok: false,
        set: Boolean(envValue),
        pin,
        mode: "cli",
        envSha256,
        declaredSchemaVersions: null,
        reason: parsed?.reason || "cli_check_failed",
      };
    }
  }

  const syntheticEnv = envValue ? { [kOpenclawPackagesEnvKey]: envValue } : {};
  const result = checkOpenclawPackageSetting({ installDir, openclawDir: stateDir, env: syntheticEnv, pin });
  const checkOk = Boolean(result.ok);
  const schemaMeta = checkOk
    ? (coreEntry ? readTarballSchemaVersions(coreEntry.path, coreEntry.sha256) : readInstalledStockSchemaVersions(installDir, pin))
    : { value: null, error: null };
  const ok = checkOk && !schemaMeta.error;
  const reason = result.reason || schemaMeta.error || null;
  return {
    ok,
    set: Boolean(result.set),
    pin,
    mode: "in-process",
    envSha256,
    declaredSchemaVersions: schemaMeta.value,
    ...(reason ? { reason } : {}),
    ...(Array.isArray(result.notChecked) ? { notChecked: result.notChecked } : {}),
  };
};

export const checkOpenclawPackages = ({ tuple, mock = false, useCli = false, alphaclawBin = kDefaultAlphaclawBin, tarballCheck = null }) => {
  const entries = tarballCheck?.entries || [];
  const prior = runSinglePackageCheck({
    pin: tuple.priorPin,
    tarballs: tuple.priorTarballs,
    installDir: tuple.installDir,
    stateDir: tuple.stateDir,
    mock,
    useCli,
    alphaclawBin,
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
    sideEntries: entries.filter((e) => e.side === "target"),
  });
  return { ok: prior.ok && target.ok, prior, target };
};

const inspectSqliteReadOnly = (dbPath, role, extra = {}) => {
  let lst;
  try {
    lst = fs.lstatSync(dbPath);
  } catch (error) {
    return {
      ...extra,
      role,
      exists: false,
      userVersion: null,
      quickCheckOk: false,
      ok: false,
      errorCode: error?.code === "ENOENT" ? "missing" : "stat_failed",
    };
  }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    return { ...extra, role, exists: true, userVersion: null, quickCheckOk: false, ok: false, errorCode: "not_regular_file" };
  }
  if (lst.size === 0) {
    return { ...extra, role, exists: true, userVersion: null, quickCheckOk: false, ok: false, errorCode: "empty_database" };
  }
  const probeWalMode = () => {
    const walPath = `${dbPath}-wal`;
    const shmPath = `${dbPath}-shm`;
    let walLstat = null;
    try {
      walLstat = fs.lstatSync(walPath);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    if (walLstat && (walLstat.isSymbolicLink() || !walLstat.isFile())) {
      const err = new Error("wal_sidecar_invalid");
      err.code = "WAL_SIDECAR_INVALID";
      throw err;
    }
    let shmPresent = false;
    try {
      const shmLstat = fs.lstatSync(shmPath);
      if (shmLstat.isSymbolicLink() || !shmLstat.isFile()) {
        const err = new Error("shm_sidecar_invalid");
        err.code = "SHM_SIDECAR_INVALID";
        throw err;
      }
      shmPresent = true;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    // Fail closed if the SQLite header cannot be read (never fall back to live-dir open).
    let fd = null;
    try {
      fd = fs.openSync(dbPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      const header = Buffer.alloc(20);
      const bytesRead = fs.readSync(fd, header, 0, 20, 0);
      const isWalHeader = bytesRead >= 20 && (header[18] === 2 || header[19] === 2);
      return { useStaging: Boolean(walLstat || shmPresent || isWalHeader), walLstat };
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch {}
      }
    }
  };

  let db = null;
  let stagingDir = null;
  try {
    const walProbe = probeWalMode();
    let targetDbPath = dbPath;
    if (walProbe.useStaging) {
      stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-rehearse-sqlite-"));
      fs.chmodSync(stagingDir, 0o700);
      const baseName = path.basename(dbPath);
      targetDbPath = path.join(stagingDir, baseName);
      const dbBefore = fs.lstatSync(dbPath);
      fs.copyFileSync(dbPath, targetDbPath);
      fs.chmodSync(targetDbPath, 0o600);
      // Copy ONLY -wal (never -shm; SQLite rebuilds -shm cleanly inside stagingDir).
      // Fail closed on any non-ENOENT stat/copy error or concurrent writer mutation.
      const srcWal = `${dbPath}-wal`;
      let walBefore = walProbe.walLstat;
      if (!walBefore) {
        try {
          walBefore = fs.lstatSync(srcWal);
        } catch (error) {
          if (error?.code !== "ENOENT") throw error;
        }
      }
      if (walBefore) {
        if (walBefore.isSymbolicLink() || !walBefore.isFile()) {
          const err = new Error("wal_sidecar_invalid");
          err.code = "WAL_SIDECAR_INVALID";
          throw err;
        }
        const dstWal = `${targetDbPath}-wal`;
        fs.copyFileSync(srcWal, dstWal);
        fs.chmodSync(dstWal, 0o600);
        const walAfter = fs.lstatSync(srcWal);
        if (walAfter.size !== walBefore.size || walAfter.mtimeMs !== walBefore.mtimeMs) {
          const err = new Error("sqlite_concurrent_write");
          err.code = "SQLITE_CONCURRENT_WRITE";
          throw err;
        }
      }
      const dbAfter = fs.lstatSync(dbPath);
      if (dbAfter.size !== dbBefore.size || dbAfter.mtimeMs !== dbBefore.mtimeMs) {
        const err = new Error("sqlite_concurrent_write");
        err.code = "SQLITE_CONCURRENT_WRITE";
        throw err;
      }
    }
    db = new DatabaseSync(targetDbPath, { readOnly: true });
    db.exec(`PRAGMA busy_timeout = ${kSqliteBusyTimeoutMs}; PRAGMA query_only = ON;`);
    const uvRow = db.prepare("PRAGMA user_version").get();
    const rawVersion = uvRow ? Object.values(uvRow)[0] : null;
    const userVersion =
      rawVersion !== null && rawVersion !== undefined && rawVersion !== "" && Number.isInteger(Number(rawVersion))
        ? Number(rawVersion)
        : null;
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
    if (stagingDir) {
      try {
        fs.rmSync(stagingDir, { recursive: true, force: true });
      } catch {}
    }
  }
};

const readConfiguredAgents = (parsedConfig, stateDir, schemaErrors = []) => {
  const map = new Map();
  if (!isPlainObject(parsedConfig?.agents)) return map;
  const homeDir = resolveGatewayHomeDir(stateDir);
  const resolveAgentDir = (raw) => {
    if (typeof raw !== "string" || !raw.trim()) return null;
    const expanded = expandHomePath(raw, homeDir);
    return path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(stateDir, expanded);
  };
  if (isPlainObject(parsedConfig.agents.entries)) {
    for (const [rawId, entry] of Object.entries(parsedConfig.agents.entries)) {
      const id = rawId.trim();
      if (!isSafeAgentId(id)) {
        schemaErrors.push("invalid_configured_agent_id");
        continue;
      }
      map.set(id, { id, agentDir: resolveAgentDir(entry?.agentDir) });
    }
  } else if (Array.isArray(parsedConfig.agents.list)) {
    for (const entry of parsedConfig.agents.list) {
      if (typeof entry?.id === "string" && entry.id.trim()) {
        const id = entry.id.trim();
        if (!isSafeAgentId(id)) {
          schemaErrors.push("invalid_configured_agent_id");
          continue;
        }
        map.set(id, { id, agentDir: resolveAgentDir(entry?.agentDir) });
      }
    }
  }
  return map;
};

export const checkSqliteIntegrity = ({
  stateDir,
  expectedSchemas = null,
  priorDeclaredSchemas = null,
  targetDeclaredSchemas = null,
  parsedConfig = null,
  mode,
}) => {
  const stateDb = inspectSqliteReadOnly(path.join(stateDir, "state", "openclaw.sqlite"), "state", {
    relativePath: "state/openclaw.sqlite",
  });

  const agentDbs = [];
  const schemaErrors = [];
  const agentsRoot = path.join(stateDir, "agents");
  const checkedAgentIds = new Set();

  // Check configured agents FIRST so a custom agentDir is never shadowed by a stale agents/<id>/agent DB.
  const configuredAgents = readConfiguredAgents(parsedConfig, stateDir, schemaErrors);
  for (const configuredId of [...configuredAgents.keys()].sort(compareCodeUnits)) {
    checkedAgentIds.add(configuredId);
    const cfg = configuredAgents.get(configuredId);
    const dbPath = cfg?.agentDir
      ? path.join(cfg.agentDir, "openclaw-agent.sqlite")
      : path.join(stateDir, "agents", configuredId, "agent", "openclaw-agent.sqlite");
    const relPath = cfg?.agentDir ? dbPath : `agents/${configuredId}/agent/openclaw-agent.sqlite`;
    let existsOnDisk = false;
    let statError = false;
    try {
      fs.lstatSync(dbPath);
      existsOnDisk = true;
    } catch (error) {
      if (error?.code !== "ENOENT") statError = true;
    }
    if (existsOnDisk) {
      agentDbs.push(inspectSqliteReadOnly(dbPath, "agent", { agentId: configuredId, relativePath: relPath }));
    } else {
      agentDbs.push({
        agentId: configuredId,
        role: "agent",
        relativePath: relPath,
        exists: false,
        userVersion: null,
        quickCheckOk: false,
        ok: false,
        errorCode: statError ? "stat_failed" : "configured_agent_db_missing",
      });
    }
  }

  // Also inspect any remaining on-disk agent directories not already covered by openclaw.json
  let agentsRootExists = false;
  try {
    fs.lstatSync(agentsRoot);
    agentsRootExists = true;
  } catch (error) {
    if (error?.code !== "ENOENT") schemaErrors.push("agents_dir_unreadable");
  }

  if (agentsRootExists) {
    let names = null;
    try {
      names = fs.readdirSync(agentsRoot).sort(compareCodeUnits);
    } catch {
      schemaErrors.push("agents_dir_unreadable");
    }
    if (names) {
      for (const agentId of names) {
        if (checkedAgentIds.has(agentId)) continue;
        const agentDir = path.join(agentsRoot, agentId);
        let st;
        try {
          st = fs.statSync(agentDir);
        } catch {
          schemaErrors.push(`agent_dir_unreadable:${agentId}`);
          continue;
        }
        if (!st.isDirectory()) continue;
        const agentSubdir = path.join(agentDir, "agent");
        const candidate = path.join(agentSubdir, "openclaw-agent.sqlite");
        let candidateExists = false;
        try {
          fs.lstatSync(candidate);
          candidateExists = true;
        } catch (error) {
          if (error?.code !== "ENOENT") {
            checkedAgentIds.add(agentId);
            agentDbs.push({ agentId, role: "agent", relativePath: `agents/${agentId}/agent/openclaw-agent.sqlite`, exists: false, userVersion: null, quickCheckOk: false, ok: false, errorCode: "stat_failed" });
            continue;
          }
          try {
            fs.lstatSync(agentSubdir);
            checkedAgentIds.add(agentId);
            agentDbs.push({ agentId, role: "agent", relativePath: `agents/${agentId}/agent/openclaw-agent.sqlite`, exists: false, userVersion: null, quickCheckOk: false, ok: false, errorCode: "missing" });
          } catch {}
          continue;
        }
        if (candidateExists) {
          checkedAgentIds.add(agentId);
          agentDbs.push(
            inspectSqliteReadOnly(candidate, "agent", {
              agentId,
              relativePath: `agents/${agentId}/agent/openclaw-agent.sqlite`,
            }),
          );
        }
      }
    }
  }

  const tuplePriorState = expectedSchemas?.prior?.state ?? null;
  const tuplePriorAgent = expectedSchemas?.prior?.agent ?? null;
  const pkgPriorState = priorDeclaredSchemas?.state ?? null;
  const pkgPriorAgent = priorDeclaredSchemas?.agent ?? null;
  const tupleTargetState = expectedSchemas?.target?.state ?? null;
  const tupleTargetAgent = expectedSchemas?.target?.agent ?? null;
  const pkgTargetState = targetDeclaredSchemas?.state ?? null;
  const pkgTargetAgent = targetDeclaredSchemas?.agent ?? null;

  // Never let stale tuple expectations mask contradicting package-declared schemaVersions!
  if (tuplePriorState != null && pkgPriorState != null && tuplePriorState !== pkgPriorState) {
    schemaErrors.push(`prior_state_schema_mismatch:tuple=${tuplePriorState},package=${pkgPriorState}`);
  }
  if (tuplePriorAgent != null && pkgPriorAgent != null && tuplePriorAgent !== pkgPriorAgent) {
    schemaErrors.push(`prior_agent_schema_mismatch:tuple=${tuplePriorAgent},package=${pkgPriorAgent}`);
  }
  if (tupleTargetState != null && pkgTargetState != null && tupleTargetState !== pkgTargetState) {
    schemaErrors.push(`target_state_schema_mismatch:tuple=${tupleTargetState},package=${pkgTargetState}`);
  }
  if (tupleTargetAgent != null && pkgTargetAgent != null && tupleTargetAgent !== pkgTargetAgent) {
    schemaErrors.push(`target_agent_schema_mismatch:tuple=${tupleTargetAgent},package=${pkgTargetAgent}`);
  }

  const priorState = pkgPriorState ?? tuplePriorState;
  const priorAgent = pkgPriorAgent ?? tuplePriorAgent;
  const targetState = pkgTargetState ?? tupleTargetState;
  const targetAgent = pkgTargetAgent ?? tupleTargetAgent;

  // Ensure the rollback binary's declared schemas can open the live databases
  if (pkgPriorState != null && stateDb.userVersion != null && pkgPriorState < stateDb.userVersion) {
    schemaErrors.push(`prior_state_schema_below_live:package=${pkgPriorState},live=${stateDb.userVersion}`);
  }
  if (pkgPriorAgent != null) {
    for (const db of agentDbs) {
      if (db.userVersion != null && pkgPriorAgent < db.userVersion) {
        schemaErrors.push(`prior_agent_schema_below_live:${db.agentId}:package=${pkgPriorAgent},live=${db.userVersion}`);
      }
    }
  }

  if (tuplePriorState != null && stateDb.userVersion !== tuplePriorState) {
    schemaErrors.push(`state_user_version_mismatch:expected=${tuplePriorState},actual=${stateDb.userVersion}`);
  }
  if (tuplePriorAgent != null) {
    if (agentDbs.length === 0) schemaErrors.push("no_agent_databases_found");
    for (const db of agentDbs) {
      if (db.userVersion !== tuplePriorAgent) {
        schemaErrors.push(`agent_user_version_mismatch:${db.agentId}:expected=${tuplePriorAgent},actual=${db.userVersion}`);
      }
    }
  }

  // Compare target schemas against declared prior AND live on-disk user_version
  const effectivePriorState = priorState ?? stateDb.userVersion;
  const effectiveAgentVersions = priorAgent != null
    ? [priorAgent]
    : agentDbs.map((db) => db.userVersion).filter((v) => v != null);

  if (targetState != null && effectivePriorState != null && targetState < effectivePriorState) {
    schemaErrors.push("target_state_schema_below_prior");
  }
  if (targetAgent != null && effectiveAgentVersions.some((v) => targetAgent < v)) {
    schemaErrors.push("target_agent_schema_below_prior");
  }

  // Compare any additional declared schema families beyond state/agent (e.g. workboard, logbook)
  let extraFamilyAdvances = false;
  let extraFamilyMismatch = false;
  if (isPlainObject(priorDeclaredSchemas) || isPlainObject(targetDeclaredSchemas)) {
    const extraKeys = new Set([
      ...Object.keys(priorDeclaredSchemas || {}),
      ...Object.keys(targetDeclaredSchemas || {}),
    ]);
    extraKeys.delete("state");
    extraKeys.delete("agent");
    for (const key of extraKeys) {
      const pVal = priorDeclaredSchemas?.[key] ?? null;
      const tVal = targetDeclaredSchemas?.[key] ?? null;
      if (tVal != null && pVal != null && tVal < pVal) {
        schemaErrors.push(`target_extra_schema_below_prior:${key}`);
      } else if (tVal != null && (pVal == null || tVal > pVal)) {
        extraFamilyAdvances = true;
      } else if (pVal !== tVal) {
        extraFamilyMismatch = true;
      }
    }
  }

  const schemaAdvances =
    extraFamilyAdvances ||
    (targetState != null && effectivePriorState != null && targetState > effectivePriorState) ||
    (targetState != null && stateDb.userVersion != null && targetState > stateDb.userVersion) ||
    (targetAgent != null && effectiveAgentVersions.some((v) => targetAgent > v)) ||
    (targetAgent != null && agentDbs.some((db) => db.userVersion != null && targetAgent > db.userVersion));

  if (mode === "schema-neutral") {
    if (targetState == null || (effectiveAgentVersions.length > 0 && targetAgent == null)) {
      schemaErrors.push("schema_neutral_target_schema_unknown");
    } else if (schemaAdvances) {
      schemaErrors.push("schema_advance_in_schema_neutral_mode");
    } else if (
      extraFamilyMismatch ||
      (pkgPriorState != null && pkgPriorState !== targetState) ||
      (pkgPriorAgent != null && targetAgent != null && pkgPriorAgent !== targetAgent)
    ) {
      schemaErrors.push("schema_neutral_prior_target_mismatch");
    }
  }

  const allQuickCheckOk = stateDb.quickCheckOk && agentDbs.every((db) => db.quickCheckOk);
  const allUserVersionsValid = stateDb.ok && agentDbs.every((db) => db.ok) && schemaErrors.length === 0;
  return {
    ok: allQuickCheckOk && allUserVersionsValid,
    stateDb,
    agentDbs,
    priorSchemaEvidence: {
      state: priorState,
      agent: priorAgent,
      stateSource: pkgPriorState != null ? "package" : tuplePriorState != null ? "tuple" : "none",
      agentSource: pkgPriorAgent != null ? "package" : tuplePriorAgent != null ? "tuple" : "none",
    },
    targetSchemaEvidence: {
      state: targetState,
      agent: targetAgent,
      stateSource: pkgTargetState != null ? "package" : tupleTargetState != null ? "tuple" : "none",
      agentSource: pkgTargetAgent != null ? "package" : tupleTargetAgent != null ? "tuple" : "none",
    },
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
    let lst = null;
    try {
      lst = fs.lstatSync(current);
    } catch (error) {
      if (error?.code !== "ENOENT") return false;
    }
    if (lst) {
      try {
        const st = fs.statSync(current);
        if (!st.isDirectory()) return false;
        fs.accessSync(current, fs.constants.W_OK | fs.constants.X_OK);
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
  let canonicalStateDir = path.resolve(stateDir);
  try { canonicalStateDir = fs.realpathSync(stateDir); } catch {}
  let canonicalManagedDir = path.resolve(managedDir);
  try { canonicalManagedDir = fs.realpathSync(managedDir); } catch {}

  const resolvedManagedDir = path.resolve(managedDir);
  const resolvedStateDir = path.resolve(stateDir);
  const configPath = path.join(canonicalStateDir, "openclaw.json");
  const recordPath = path.join(canonicalManagedDir, kBootMigrationFileName);
  const legacyRecordPath = path.join(canonicalManagedDir, "openclaw-channel-state.json");
  const snapshotPath = path.join(canonicalManagedDir, `openclaw.json.pre-${targetPin}`);
  const lexicalSnapshotPath = path.join(resolvedManagedDir, `openclaw.json.pre-${targetPin}`);
  let liveConfigSha256 = null;
  let liveLastTouchedVersion = null;
  let completedForVersion = null;
  let agentLayout = null;

  const fail = (status, reason) => ({
    ok: false,
    status,
    reason,
    liveConfigSha256,
    liveLastTouchedVersion,
    completedForVersion,
    snapshotPath,
    agentLayout,
  });

  let configLstat;
  try {
    configLstat = fs.lstatSync(configPath);
  } catch (error) {
    return fail(
      error?.code === "ENOENT" ? "missing_live_config" : "live_config_unreadable",
      error?.code === "ENOENT" ? "openclaw.json does not exist in stateDir" : "could not stat openclaw.json",
    );
  }
  if (configLstat.isSymbolicLink() || !configLstat.isFile()) {
    return fail("live_config_invalid", "openclaw.json must be a regular non-symlink file");
  }
  let liveBytes;
  try {
    liveBytes = fs.readFileSync(configPath);
  } catch {
    return fail("live_config_unreadable", "could not read openclaw.json");
  }
  if (!liveBytes.length) return fail("live_config_empty", "openclaw.json is empty");

  liveConfigSha256 = sha256Buffer(liveBytes);
  const parsedRes = parseOpenclawJson5(liveBytes.toString("utf8"));
  if (!parsedRes.ok) return fail("live_config_unparseable", "openclaw.json is not valid JSON/JSON5");
  agentLayout = projectSafeAgentLayout(parsedRes.value);
  liveLastTouchedVersion =
    typeof parsedRes.value?.meta?.lastTouchedVersion === "string"
      ? parsedRes.value.meta.lastTouchedVersion.trim()
      : null;

  const readRecordAndCompleted = () => {
    let rec = {};
    if (fs.existsSync(recordPath)) {
      let parsed;
      try {
        parsed = JSON.parse(fs.readFileSync(recordPath, "utf8"));
      } catch {
        return { error: fail("migration_record_unreadable", "openclaw-boot-migration.json is unreadable") };
      }
      if (!isPlainObject(parsed)) {
        return { error: fail("migration_record_unreadable", "openclaw-boot-migration.json is not a JSON object") };
      }
      rec = parsed;
    }
    let completed =
      typeof rec.completedForVersion === "string" && rec.completedForVersion.trim()
        ? rec.completedForVersion.trim()
        : null;
    if (!completed && fs.existsSync(legacyRecordPath)) {
      let legacy;
      try {
        legacy = JSON.parse(fs.readFileSync(legacyRecordPath, "utf8"));
      } catch {
        return { error: fail("migration_record_unreadable", "openclaw-channel-state.json is unreadable") };
      }
      if (!isPlainObject(legacy)) {
        return { error: fail("migration_record_unreadable", "openclaw-channel-state.json is not a JSON object") };
      }
      const legacyVersion = legacy?.configMigration?.completedForVersion;
      if (typeof legacyVersion === "string" && legacyVersion.trim()) {
        completed = legacyVersion.trim();
      }
    }
    return { record: rec, completedForVersion: completed, error: null };
  };

  let stateRead = readRecordAndCompleted();
  if (stateRead.error) return stateRead.error;
  let record = stateRead.record;
  completedForVersion = stateRead.completedForVersion;

  // Inspect snapshot entry BEFORE calling any writer so symlink traps and stale stamps fail closed first.
  const inspectSnapshotLstat = () => {
    try {
      return { lstat: fs.lstatSync(snapshotPath), present: true, error: null };
    } catch (error) {
      if (error?.code === "ENOENT") return { lstat: null, present: false, error: null };
      return { lstat: null, present: false, error: fail("snapshot_invalid", "snapshot_stat_failed") };
    }
  };

  let snapProbe = inspectSnapshotLstat();
  if (snapProbe.error) return snapProbe.error;
  if (snapProbe.present && (snapProbe.lstat.isSymbolicLink() || !snapProbe.lstat.isFile())) {
    return fail("snapshot_invalid", "symlink_rejected");
  }

  const isUpgrade = compareVersionParts(targetPin, priorPin) > 0;
  const alreadyStampedByTarget =
    isUpgrade &&
    Boolean(liveLastTouchedVersion) &&
    kExactVersionPattern.test(liveLastTouchedVersion) &&
    compareVersionParts(liveLastTouchedVersion, targetPin) >= 0;

  const verifyExistingSnapshot = (rec, probe) => {
    const kept = isPlainObject(rec.preUpgradeConfig) ? rec.preUpgradeConfig : null;
    const snapshotLstat = probe.lstat;
    const snapshotEntryPresent = probe.present;
    const receiptTargetsPin =
      kept?.toVersion === targetPin || kept?.path === snapshotPath || kept?.path === lexicalSnapshotPath;

    if (!snapshotEntryPresent && !receiptTargetsPin) return null;

    if (snapshotEntryPresent && (snapshotLstat.isSymbolicLink() || !snapshotLstat.isFile())) {
      return fail("snapshot_invalid", "symlink_rejected");
    }
    if (!kept || !snapshotEntryPresent) {
      return fail("snapshot_invalid", snapshotEntryPresent ? "receipt_missing" : "snapshot_file_missing");
    }
    if ((snapshotLstat.mode & 0o077) !== 0) return fail("snapshot_invalid", "mode_unsafe");
    if (typeof kept.path !== "string" || !kept.path.trim()) {
      return fail("snapshot_invalid", "path_mismatch");
    }
    if (kept.path !== snapshotPath && kept.path !== lexicalSnapshotPath) {
      return fail("snapshot_invalid", "path_mismatch");
    }
    let keptLstat;
    try {
      keptLstat = fs.lstatSync(kept.path);
    } catch {
      return fail("snapshot_invalid", "path_mismatch");
    }
    if (keptLstat.isSymbolicLink() || !keptLstat.isFile()) {
      return fail("snapshot_invalid", "symlink_rejected");
    }
    let keptReal = kept.path;
    let snapReal = snapshotPath;
    try { keptReal = fs.realpathSync(kept.path); } catch {}
    try { snapReal = fs.realpathSync(snapshotPath); } catch {}
    if (keptReal !== snapReal) return fail("snapshot_invalid", "path_mismatch");
    if (typeof kept.toVersion !== "string" || kept.toVersion !== targetPin) {
      return fail("snapshot_invalid", "version_mismatch");
    }
    if (isUpgrade && (typeof kept.fromVersion !== "string" || kept.fromVersion !== priorPin)) {
      return fail("snapshot_invalid", "from_version_mismatch");
    }
    if (isUpgrade && completedForVersion && completedForVersion !== targetPin && completedForVersion !== priorPin) {
      return fail("snapshot_invalid", "completed_version_mismatch");
    }
    if (typeof kept.at !== "number" || !Number.isFinite(kept.at)) {
      return fail("snapshot_invalid", "missing_receipt_timestamp");
    }
    if (typeof rec.at === "number" && completedForVersion !== targetPin && kept.at < rec.at) {
      return fail("snapshot_invalid", "snapshot_stale");
    }

    let snapHash;
    try {
      snapHash = hashFileStreamSync(snapshotPath, { noFollow: true });
    } catch (error) {
      return fail("snapshot_invalid", error?.code === "NOT_REGULAR_FILE" ? "symlink_rejected" : "snapshot_read_failed");
    }
    if ((snapHash.stat.mode & 0o077) !== 0) return fail("snapshot_invalid", "mode_unsafe");
    const receiptSha = typeof kept.sha256 === "string" ? kept.sha256.toLowerCase() : "";
    if (!snapHash.bytes || !kSha256Pattern.test(receiptSha) || !timingSafeStringEqual(snapHash.sha256, receiptSha)) {
      return fail("snapshot_invalid", "sha256_mismatch");
    }
    return {
      ok: true,
      status: "verified",
      liveConfigSha256,
      liveLastTouchedVersion,
      completedForVersion,
      snapshotPath,
      snapshotSha256: snapHash.sha256,
      snapshotBytes: snapHash.bytes,
      agentLayout,
    };
  };

  // Verify any existing snapshot/receipt BEFORE invoking any writer so authentic pre-upgrade
  // snapshots are never overwritten and unverified snapshots under a stamped config fail closed.
  const preExisting = verifyExistingSnapshot(record, snapProbe);
  if (preExisting) {
    if (preExisting.ok) return preExisting;
    if (alreadyStampedByTarget) {
      return fail(
        "unverified_after_stamp",
        `openclaw.json is already stamped by ${liveLastTouchedVersion} and existing snapshot is invalid (${preExisting.reason})`,
      );
    }
    if (dryRun || !ensureSnapshot) return preExisting;
  }

  if (!dryRun && ensureSnapshot) {
    if (alreadyStampedByTarget) {
      return fail(
        "unverified_after_stamp",
        `openclaw.json is already stamped by ${liveLastTouchedVersion} without a verified pre-upgrade snapshot`,
      );
    }
    if (isUpgrade) {
      if (!completedForVersion) {
        return fail("ensure_snapshot_failed", "migration_record_missing_completed_version");
      }
      if (priorPin && completedForVersion !== priorPin) {
        return fail("ensure_snapshot_failed", "completed_version_mismatch");
      }
    }
    try {
      if (fs.lstatSync(resolvedManagedDir).isSymbolicLink()) {
        return fail("ensure_snapshot_failed", "managed_dir_symlink_rejected");
      }
    } catch (error) {
      if (error?.code !== "ENOENT") return fail("ensure_snapshot_failed", "managed_dir_stat_failed");
    }
    const ensured = ensureVerifiedPreUpgradeConfig({
      managedDir: resolvedManagedDir,
      openclawDir: resolvedStateDir,
      installedVersion: targetPin,
      logger: { log() {}, warn() {} },
    });
    if (!ensured.ok || ensured.status !== "kept") {
      return fail(
        "ensure_snapshot_failed",
        ensured.reason || (ensured.status ? `snapshot_${ensured.status}` : "snapshot_unverified"),
      );
    }
    stateRead = readRecordAndCompleted();
    if (stateRead.error) return stateRead.error;
    record = stateRead.record;
    completedForVersion = stateRead.completedForVersion;
    snapProbe = inspectSnapshotLstat();
    if (snapProbe.error) return snapProbe.error;
    const postVerified = verifyExistingSnapshot(record, snapProbe);
    return postVerified || fail("ensure_snapshot_failed", "snapshot_post_verify_failed");
  }

  if (alreadyStampedByTarget) {
    return fail("unverified_after_stamp", `openclaw.json is already stamped by ${liveLastTouchedVersion} without a verified pre-upgrade snapshot`);
  }
  if (requireExistingSnapshot) return fail("missing_snapshot", `required pre-upgrade snapshot ${path.basename(snapshotPath)} not found`);
  if (isUpgrade) {
    if (!completedForVersion) {
      return fail("missing_completed_version", "migration record has no completedForVersion; AlphaClaw pre-upgrade snapshot writer would skip capture");
    }
    if (priorPin && completedForVersion !== priorPin) {
      return fail("completed_version_mismatch", `completedForVersion (${completedForVersion}) does not match priorPin (${priorPin})`);
    }
    if (compareVersionParts(targetPin, completedForVersion) <= 0) {
      return fail("not_upgrade_for_recorded_pin", `completedForVersion (${completedForVersion}) is not below targetPin (${targetPin})`);
    }
  }
  if (!isTargetOrAncestorWritable(canonicalManagedDir)) return fail("managed_dir_not_writable", "managedDir is not writable for pre-upgrade snapshot capture");

  return {
    ok: true,
    status: "ready_to_capture",
    liveConfigSha256,
    liveLastTouchedVersion,
    completedForVersion,
    snapshotPath,
    agentLayout,
  };
};

export const checkRollbackBackup = ({ rollbackBackupPath = null, rollbackBackupSha256 = null, requireRollbackBackup = false, stateDir }) => {
  if (!rollbackBackupPath) {
    if (requireRollbackBackup) {
      return { ok: false, verified: false, status: "missing_required_backup", reason: "rollbackBackupPath is required" };
    }
    return { ok: true, verified: false, status: "not_provided_preflight_only" };
  }

  let resolvedStateDir = path.resolve(stateDir);
  try {
    resolvedStateDir = fs.realpathSync(stateDir);
  } catch {}

  let lst;
  try {
    lst = fs.lstatSync(rollbackBackupPath);
  } catch {
    return { ok: false, verified: false, status: "backup_missing", reason: "missing", path: rollbackBackupPath };
  }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    return { ok: false, verified: false, status: "backup_invalid", reason: "not_regular_file", path: rollbackBackupPath };
  }
  if ((lst.mode & 0o077) !== 0) {
    return { ok: false, verified: false, status: "backup_invalid", reason: "mode_unsafe", path: rollbackBackupPath };
  }
  let parentStat;
  try {
    parentStat = fs.statSync(path.dirname(rollbackBackupPath));
  } catch {
    return { ok: false, verified: false, status: "backup_invalid", reason: "parent_stat_failed", path: rollbackBackupPath };
  }
  if ((parentStat.mode & 0o022) !== 0) {
    return { ok: false, verified: false, status: "backup_invalid", reason: "parent_mode_unsafe", path: rollbackBackupPath };
  }
  let resolvedBackup = rollbackBackupPath;
  try {
    resolvedBackup = fs.realpathSync(rollbackBackupPath);
  } catch {}
  if (isPathInside(resolvedBackup, resolvedStateDir) || isPathInside(path.resolve(rollbackBackupPath), path.resolve(stateDir))) {
    return { ok: false, verified: false, status: "backup_invalid", reason: "inside_state_dir", path: rollbackBackupPath };
  }
  let hashed;
  try {
    hashed = hashFileStreamSync(rollbackBackupPath, { noFollow: true });
  } catch {
    return { ok: false, verified: false, status: "backup_invalid", reason: "read_failed", path: rollbackBackupPath };
  }
  if ((hashed.stat.mode & 0o077) !== 0) {
    return { ok: false, verified: false, status: "backup_invalid", reason: "mode_unsafe", path: rollbackBackupPath };
  }
  if (!hashed.bytes) {
    return { ok: false, verified: false, status: "backup_invalid", reason: "empty_backup", path: rollbackBackupPath };
  }
  if (!rollbackBackupSha256) {
    if (requireRollbackBackup) {
      return { ok: false, verified: false, status: "backup_invalid", reason: "missing_pinned_sha256", path: rollbackBackupPath, bytes: hashed.bytes, sha256: hashed.sha256 };
    }
    return { ok: true, verified: false, status: "unpinned_digest", path: rollbackBackupPath, bytes: hashed.bytes, sha256: hashed.sha256 };
  }
  if (!timingSafeStringEqual(hashed.sha256, rollbackBackupSha256)) {
    return { ok: false, verified: false, status: "backup_invalid", reason: "sha256_mismatch", path: rollbackBackupPath, actualSha256: hashed.sha256 };
  }
  return { ok: true, verified: true, status: "digest_verified", path: rollbackBackupPath, bytes: hashed.bytes, sha256: hashed.sha256 };
};

export const parseLinuxMountPoints = (mountinfoText) => {
  const points = new Set();
  for (const line of String(mountinfoText || "").split("\n")) {
    if (!line.trim()) continue;
    const fields = line.split(" ");
    if (fields.length < 5) continue;
    const unescaped = fields[4].replace(/\\([0-7]{3})/g, (_, oct) => String.fromCharCode(parseInt(oct, 8)));
    points.add(unescaped);
  }
  return points;
};

const readSystemMountPoints = (fsModule = fs) => {
  try {
    if (typeof fsModule.readFileSync === "function" && fsModule.existsSync?.("/proc/self/mountinfo")) {
      const parsed = parseLinuxMountPoints(fsModule.readFileSync("/proc/self/mountinfo", "utf8"));
      return parsed.size > 0 ? parsed : null;
    }
  } catch {}
  return null;
};

export class SwapGuardError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "SwapGuardError";
    this.code = code;
  }
}

export const assertSwapTargetSafe = ({ targetPath, stagingParentDir = null, fsModule = fs, mountPoints = null }) => {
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

  if (mountPoints instanceof Set && mountPoints.size === 0) {
    throw new SwapGuardError("MOUNTINFO_UNAVAILABLE", "mountPoints set is empty; cannot verify mount boundaries");
  }
  const mounts = mountPoints instanceof Set ? mountPoints : readSystemMountPoints(fsModule);
  const enclosingMount = (dirPath) => {
    if (!mounts) return null;
    let cur = path.resolve(dirPath);
    while (true) {
      if (mounts.has(cur)) return cur;
      const parent = path.dirname(cur);
      if (parent === cur) return null;
      cur = parent;
    }
  };

  if (targetStat.dev !== fsModule.statSync(targetParent).dev || (mounts && mounts.has(resolvedTarget))) {
    throw new SwapGuardError("MOUNTPOINT_SWAP_FORBIDDEN", "swap target is a mountpoint or bind mount (rename(2) would fail EBUSY/EXDEV)");
  }
  if (mounts) {
    for (const mp of mounts) {
      if (mp !== resolvedTarget && isPathInside(mp, resolvedTarget)) {
        throw new SwapGuardError("SUBMOUNT_INSIDE_TARGET_FORBIDDEN", "swap target contains a nested mountpoint that would move aside during rename");
      }
    }
  }

  let resolvedStagingParent;
  try {
    resolvedStagingParent = fsModule.realpathSync(stagingParentDir || targetParent);
  } catch {
    throw new SwapGuardError("STAGING_PARENT_MISSING", "stagingParentDir does not exist or cannot be resolved");
  }
  if (isPathInside(resolvedStagingParent, resolvedTarget)) {
    throw new SwapGuardError("STAGING_INSIDE_TARGET_FORBIDDEN", "stagingParentDir cannot be inside or equal to swap target");
  }
  let stagingStat;
  try {
    stagingStat = fsModule.statSync(resolvedStagingParent);
  } catch {
    throw new SwapGuardError("STAGING_PARENT_MISSING", "stagingParentDir cannot be statted");
  }
  if (!stagingStat.isDirectory()) throw new SwapGuardError("STAGING_PARENT_NOT_DIRECTORY", "stagingParentDir is not a directory");
  if (stagingStat.dev !== targetStat.dev) {
    throw new SwapGuardError("CROSS_DEVICE_SWAP_FORBIDDEN", "stagingParentDir is on a different device (st_dev mismatch; rename(2) would fail EXDEV)");
  }
  if (mounts) {
    const targetParentMount = enclosingMount(targetParent);
    const stagingParentMount = enclosingMount(resolvedStagingParent);
    if (!targetParentMount || !stagingParentMount || targetParentMount !== stagingParentMount) {
      throw new SwapGuardError("CROSS_MOUNT_SWAP_FORBIDDEN", "stagingParentDir and target parent reside under different or unresolved mounts (rename(2) would fail EXDEV)");
    }
  }

  const rwDirMask = fs.constants.W_OK | fs.constants.X_OK;
  try {
    fsModule.accessSync(targetParent, rwDirMask);
  } catch {
    throw new SwapGuardError("TARGET_PARENT_NOT_WRITABLE", "target parent directory is not writable/searchable for atomic rename");
  }
  try {
    fsModule.accessSync(resolvedStagingParent, rwDirMask);
  } catch {
    throw new SwapGuardError("STAGING_PARENT_NOT_WRITABLE", "stagingParentDir is not writable/searchable");
  }

  return {
    resolvedTarget,
    targetParent,
    resolvedStagingParent,
    stDev: String(targetStat.dev),
    mountinfoVerified: Boolean(mounts),
  };
};

export const checkSwapGuard = ({ stateDir, stagingParentDir = null, targetPin, fsModule = fs, mountPoints = null }) => {
  const lexicalPath = path.resolve(stateDir);
  let lexicalLstat;
  try {
    lexicalLstat = fsModule.lstatSync(lexicalPath);
  } catch {
    return { ok: false, reason: "state_dir_missing", lexicalPath, resolvedPath: null, isSymlink: false, isMountpoint: false, nonMountpointVerified: false, sameStDev: false, stagingParentWritable: false, targetParentWritable: false, lexicalPathSwapRejected: false };
  }
  const isSymlink = lexicalLstat.isSymbolicLink();
  let resolvedPath;
  try {
    resolvedPath = fsModule.realpathSync(lexicalPath);
  } catch {
    return { ok: false, reason: "realpath_failed", lexicalPath, resolvedPath: null, isSymlink, isMountpoint: false, nonMountpointVerified: false, sameStDev: false, stagingParentWritable: false, targetParentWritable: false, lexicalPathSwapRejected: false };
  }

  const isAliased = isSymlink || resolvedPath !== lexicalPath;
  let lexicalPathSwapRejected = true;
  if (isAliased) {
    try {
      assertSwapTargetSafe({ targetPath: lexicalPath, stagingParentDir, fsModule, mountPoints });
      lexicalPathSwapRejected = false;
    } catch (error) {
      lexicalPathSwapRejected = error?.code === "LEXICAL_SYMLINK_SWAP_FORBIDDEN";
    }
  }

  try {
    const safe = assertSwapTargetSafe({ targetPath: resolvedPath, stagingParentDir, fsModule, mountPoints });
    const nonMountpointVerified = Boolean(safe.mountinfoVerified);
    return {
      ok: lexicalPathSwapRejected && nonMountpointVerified,
      ...(!nonMountpointVerified ? { reason: "mountinfo_unavailable" } : {}),
      lexicalPath,
      resolvedPath: safe.resolvedTarget,
      targetParent: safe.targetParent,
      stagingParent: safe.resolvedStagingParent,
      stDev: safe.stDev,
      isSymlink,
      isAliased,
      isMountpoint: false,
      nonMountpointVerified,
      sameStDev: true,
      targetParentWritable: true,
      stagingParentWritable: true,
      lexicalPathSwapRejected,
      plannedFailedAsidePrefix: `.failed-${targetPin}-`,
    };
  } catch (error) {
    const code = error?.code || "SWAP_GUARD_FAILED";
    // Default every unverified sub-check to false on error (never fabricate true invariants).
    return {
      ok: false,
      reason: code,
      lexicalPath,
      resolvedPath,
      isSymlink,
      isAliased,
      isMountpoint: code === "MOUNTPOINT_SWAP_FORBIDDEN",
      nonMountpointVerified: false,
      sameStDev: false,
      targetParentWritable: false,
      stagingParentWritable: false,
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
    const names = fs.readdirSync(current).sort(compareCodeUnits);
    const subdirs = [];
    for (const name of names) {
      if (kIgnoredWorkspaceDirs.has(name)) continue;
      const abs = path.join(current, name);
      const rel = path.relative(resolvedRoot, abs).split(path.sep).join("/");
      const lst = fs.lstatSync(abs);
      if (lst.isDirectory()) subdirs.push(abs);
      else if (lst.isSymbolicLink()) {
        const target = fs.readlinkSync(abs);
        entries.push(`L\0${Buffer.byteLength(rel)}\0${rel}\0${Buffer.byteLength(target)}\0${target}`);
        fileCount += 1;
      } else if (lst.isFile()) {
        const { sha256, bytes } = hashFileStreamSync(abs, { noFollow: true });
        entries.push(`F\0${Buffer.byteLength(rel)}\0${rel}\0${bytes}\0${sha256}`);
        fileCount += 1;
        totalBytes += bytes;
      }
    }
    for (let i = subdirs.length - 1; i >= 0; i -= 1) stack.push(subdirs[i]);
  }

  entries.sort(compareCodeUnits);
  const treeHash = crypto.createHash("sha256");
  for (const record of entries) {
    treeHash.update(record);
    treeHash.update("\0\n");
  }
  return { resolvedDir: resolvedRoot, fileCount, totalBytes, sha256: treeHash.digest("hex") };
};

const collectConfiguredWorkspaces = (parsedConfig, resolvedStateDir = null) => {
  const homeDir = resolveGatewayHomeDir(resolvedStateDir);
  const normalizeWs = (v) => {
    const expanded = expandHomePath(v, homeDir);
    return path.isAbsolute(expanded) ? path.resolve(expanded) : expanded;
  };
  const found = new Set();
  const defaultsWs =
    typeof parsedConfig?.agents?.defaults?.workspace === "string" && parsedConfig.agents.defaults.workspace.trim()
      ? normalizeWs(parsedConfig.agents.defaults.workspace)
      : null;

  const entries = [];
  if (isPlainObject(parsedConfig?.agents?.entries)) {
    for (const [rawId, entry] of Object.entries(parsedConfig.agents.entries)) {
      const id = rawId.trim();
      if (isSafeAgentId(id)) entries.push({ id, entry });
    }
  } else if (Array.isArray(parsedConfig?.agents?.list)) {
    for (const entry of parsedConfig.agents.list) {
      const id = typeof entry?.id === "string" ? entry.id.trim() : "";
      if (isSafeAgentId(id)) entries.push({ id, entry });
    }
  }

  if (entries.length === 1) {
    const { entry } = entries[0];
    const explicit = typeof entry?.workspace === "string" && entry.workspace.trim() ? normalizeWs(entry.workspace) : null;
    if (explicit) found.add(explicit);
    else if (defaultsWs) found.add(defaultsWs);
    else if (resolvedStateDir) found.add(path.join(resolvedStateDir, "workspace"));
  } else if (entries.length > 1) {
    const explicitOwnership = parsedConfig?.agents?.ownership === "explicit";
    const ownerId =
      parsedConfig?.agents?.defaults?.systemAgent?.agentId ||
      (entries.some((e) => e.id === "main") ? "main" : entries[0].id);
    for (const { id, entry } of entries) {
      const explicit = typeof entry?.workspace === "string" && entry.workspace.trim() ? normalizeWs(entry.workspace) : null;
      if (explicit) {
        found.add(explicit);
      } else if (defaultsWs) {
        if (explicitOwnership || id !== ownerId) {
          found.add(path.join(defaultsWs, id));
        } else {
          found.add(defaultsWs);
        }
      } else if (resolvedStateDir) {
        found.add(id === ownerId ? path.join(resolvedStateDir, "workspace") : path.join(resolvedStateDir, `workspace-${id}`));
      }
    }
  } else if (defaultsWs) {
    found.add(defaultsWs);
  }
  return [...found].sort(compareCodeUnits);
};

export const checkWorkspaceHash = ({
  stateDir,
  workspaceDir = null,
  compareWorkspaceDir = null,
  expectedWorkspaceSha256 = null,
  allowEmptyWorkspace = false,
  parsedConfig = undefined,
}) => {
  let resolvedStateDir = path.resolve(stateDir);
  try {
    resolvedStateDir = fs.realpathSync(stateDir);
  } catch {}

  let targetWorkspace = workspaceDir ? expandHomePath(workspaceDir) : null;
  if (!targetWorkspace) {
    let cfg = parsedConfig;
    if (cfg === undefined) {
      const cfgPath = path.join(stateDir, "openclaw.json");
      if (fs.existsSync(cfgPath)) {
        let rawCfg;
        try {
          rawCfg = fs.readFileSync(cfgPath, "utf8");
        } catch {
          return { ok: false, reason: "config_unreadable", workspaceDir: null, resolvedWorkspaceDir: null, isExternal: false, fileCount: 0, totalBytes: 0, sha256: null, nonEmpty: false, hashMatched: false };
        }
        const parsed = parseOpenclawJson5(rawCfg);
        if (!parsed.ok) {
          return { ok: false, reason: "config_unparseable", workspaceDir: null, resolvedWorkspaceDir: null, isExternal: false, fileCount: 0, totalBytes: 0, sha256: null, nonEmpty: false, hashMatched: false };
        }
        cfg = parsed.value;
      } else {
        cfg = null;
      }
    } else if (cfg === null && fs.existsSync(path.join(stateDir, "openclaw.json"))) {
      return { ok: false, reason: "config_unparseable", workspaceDir: null, resolvedWorkspaceDir: null, isExternal: false, fileCount: 0, totalBytes: 0, sha256: null, nonEmpty: false, hashMatched: false };
    }

    const configured = collectConfiguredWorkspaces(cfg, resolvedStateDir);
    if (configured.length > 1) {
      return { ok: false, reason: "ambiguous_multiple_workspaces", configuredWorkspaces: configured, workspaceDir: null, resolvedWorkspaceDir: null, isExternal: false, fileCount: 0, totalBytes: 0, sha256: null, nonEmpty: false, hashMatched: false };
    }
    if (configured.length === 1) {
      if (!path.isAbsolute(configured[0])) {
        return { ok: false, reason: "workspace_path_not_absolute", workspaceDir: configured[0], resolvedWorkspaceDir: null, isExternal: false, fileCount: 0, totalBytes: 0, sha256: null, nonEmpty: false, hashMatched: false };
      }
      targetWorkspace = configured[0];
    } else {
      targetWorkspace = path.join(stateDir, "workspace");
    }
  }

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
  const { dryRun = false, mock = false, useCli = false, ensureSnapshot = false, alphaclawBin = kDefaultAlphaclawBin, fsModule = fs, mountPoints = null } = options;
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
      rollbackBackupVerified: false,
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
        rollback_backup_ready: false,
        swap_realpath_resolved: false,
        swap_same_st_dev: false,
        swap_non_mountpoint: false,
        swap_rejects_lexical_symlink: false,
        workspace_non_empty: false,
        workspace_hash_matched: false,
        one_way_preflight_ready: false,
      },
      failures: validation.errors.map((e) => `tuple:${e}`),
    };
  }

  const { tuple, tupleSha256 } = validation;
  const tarballStep = measureSync(() => verifyTarballsSha256(tuple));
  const packageStep = measureSync(() => checkOpenclawPackages({ tuple, mock, useCli, alphaclawBin, tarballCheck: tarballStep.value }));
  const snapshotStep = measureSync(() => checkPreUpgradeConfigSnapshot({ ...tuple, dryRun, ensureSnapshot }));
  const { agentLayout, ...snapshotPublic } = snapshotStep.value;
  const sqliteStep = measureSync(() =>
    checkSqliteIntegrity({
      stateDir: tuple.stateDir,
      expectedSchemas: tuple.expectedSchemas,
      priorDeclaredSchemas: packageStep.value.prior.declaredSchemaVersions,
      targetDeclaredSchemas: packageStep.value.target.declaredSchemaVersions,
      parsedConfig: agentLayout,
      mode: tuple.mode,
    }),
  );
  const backupStep = measureSync(() => checkRollbackBackup(tuple));
  const swapStep = measureSync(() => checkSwapGuard({ ...tuple, fsModule, mountPoints }));
  const workspaceStep = measureSync(() => checkWorkspaceHash({ ...tuple, parsedConfig: agentLayout }));

  const checks = {
    tuple: { ok: true, mode: tuple.mode, priorPin: tuple.priorPin, targetPin: tuple.targetPin },
    tarball_sha256: tarballStep.value,
    openclaw_package_check: packageStep.value,
    sqlite_integrity: sqliteStep.value,
    pre_upgrade_config_snapshot: snapshotPublic,
    rollback_backup: backupStep.value,
    swap_guard: swapStep.value,
    workspace_hash: workspaceStep.value,
  };

  const invariants = {
    tuple_valid: true,
    tarballs_verified: tarballStep.value.ok,
    package_check_passed: packageStep.value.ok,
    sqlite_quick_check_passed: sqliteStep.value.allQuickCheckOk,
    sqlite_user_versions_valid: sqliteStep.value.allUserVersionsValid,
    pre_upgrade_snapshot_safe: snapshotPublic.ok,
    rollback_backup_ready: backupStep.value.ok,
    swap_realpath_resolved: Boolean(swapStep.value.resolvedPath),
    swap_same_st_dev: Boolean(swapStep.value.sameStDev),
    swap_non_mountpoint: Boolean(swapStep.value.nonMountpointVerified),
    swap_rejects_lexical_symlink: Boolean(swapStep.value.lexicalPathSwapRejected),
    workspace_non_empty: Boolean(workspaceStep.value.nonEmpty),
    workspace_hash_matched: Boolean(workspaceStep.value.hashMatched),
    one_way_preflight_ready:
      tuple.mode === "one-way"
        ? Boolean(swapStep.value.ok && snapshotPublic.ok && sqliteStep.value.ok && packageStep.value.prior.ok && backupStep.value.ok)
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
    rollbackBackupVerified: Boolean(backupStep.value.verified),
    startedAt,
    finishedAt: new Date().toISOString(),
    timings: {
      totalMs: roundMs(totalStart),
      tarballSha256Ms: tarballStep.durationMs,
      openclawPackageCheckMs: packageStep.durationMs,
      sqliteIntegrityMs: sqliteStep.durationMs,
      preUpgradeConfigSnapshotMs: snapshotStep.durationMs,
      rollbackBackupMs: backupStep.durationMs,
      swapGuardMs: swapStep.durationMs,
      workspaceHashMs: workspaceStep.durationMs,
    },
    checks,
    invariants,
    failures,
  };
};

const readFlagValue = (argv, index, flagName, { allowDash = false } = {}) => {
  const next = argv[index + 1];
  if (!next || (!allowDash && next.startsWith("-")) || (allowDash && next !== "-" && next.startsWith("-"))) {
    return { error: `Missing value for ${flagName}` };
  }
  return { value: next };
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
    else if (token === "--tuple") {
      const r = readFlagValue(argv, i, "--tuple", { allowDash: true });
      if (r.error) return r;
      args.tuplePath = r.value;
      i += 1;
    } else if (token.startsWith("--tuple=")) {
      const val = token.slice("--tuple=".length);
      if (!val || (val !== "-" && val.startsWith("-"))) return { error: "Missing value for --tuple" };
      args.tuplePath = val;
    } else if (token === "--out") {
      const r = readFlagValue(argv, i, "--out");
      if (r.error) return r;
      args.outPath = r.value;
      i += 1;
    } else if (token.startsWith("--out=")) {
      const val = token.slice("--out=".length);
      if (!val || val.startsWith("-")) return { error: "Missing value for --out" };
      args.outPath = val;
    } else {
      return { error: `Unknown argument: ${token}` };
    }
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
    try {
      const outDir = path.dirname(path.resolve(parsed.outPath));
      fs.mkdirSync(outDir, { recursive: true });
      writeFileAtomic(parsed.outPath, serialized, { mode: 0o600 });
    } catch (error) {
      process.stderr.write(`Could not write receipt to ${parsed.outPath}: ${error?.message || "write_error"}\n`);
      return 2;
    }
  }
  process.stdout.write(serialized);
  return receipt.ok ? 0 : 1;
};

let isDirectInvocation = false;
if (process.argv[1]) {
  try {
    isDirectInvocation = fs.realpathSync(process.argv[1]) === fs.realpathSync(kScriptFile);
  } catch {
    isDirectInvocation = path.resolve(process.argv[1]) === kScriptFile;
  }
}
if (isDirectInvocation) {
  process.exitCode = main();
}
