const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { types } = require("node:util");
const { readRegularFileBounded } = require("./utils/bounded-file");

const kDoctorCompatRootEnvKey = "ALPHACLAW_DOCTOR_COMPAT_ROOT";
const kDoctorCompatVersionEnvKey = "ALPHACLAW_DOCTOR_COMPAT_VERSION";
const kDoctorHooksPath = path.join(__dirname, "openclaw-doctor-hooks.mjs");
const kPackageManifestMaxBytes = 256 * 1024;
const kPackageOverrideMarkerName = ".alphaclaw-package.json";

// Pinned stock OpenClaw module hashes for OpenClaw #203442 compatibility.
// Only published stock builds are listed here: custom/rebuilt packages (such
// as ALPHACLAW_OPENCLAW_PACKAGES overrides marked by .alphaclaw-package.json)
// or already-patched installs miss the pre-arming checks and pass through
// unmodified with a log note.
const kDoctorCompatEntries = Object.freeze({
  "2026.11.12": Object.freeze({
    version: "2026.11.12",
    issue: "openclaw/openclaw#203442",
    relativeModulePath: "dist/automatic-config-repair-O6pE635A.mjs",
    relativeHelperPath: "dist/plugin-setup-module-ClPG_aI5.mjs",
    helperSpecifier: "./plugin-setup-module-ClPG_aI5.mjs",
    sourceBytes: 6151,
    sourceSha256: "0c267fdb262dda9d28bd845094357dc5e7d9cd2a886f25509434c53de5d00285",
    helperBytes: 79743,
    helperSha256: "ff1c91a684a5a1fb0d95ef897bcbe2e8b92dde051d978c29aa619825352923f6",
    importPrefix: 'import{a as __alphaclawPreparedRead,t as __alphaclawPrepErr}from"./plugin-setup-module-ClPG_aI5.mjs";',
    originalStatement: "const d=t?restoreDoctorConfigEnvRefs(u,prepareDoctorConfigReferenceSource(e)):u;",
    patchedStatement: "const d=t?await withPluginContracts(()=>{const __seen=new Set;return __alphaclawPreparedRead(()=>{try{return restoreDoctorConfigEnvRefs(u,prepareDoctorConfigReferenceSource(e))}catch(__err){if(__err instanceof __alphaclawPrepErr){const __k=`${__err.record?.id}\0${__err.source}\0${__err.rootDir}\0${__err.stateOperations}`;if(__seen.has(__k))throw new Error(`${__err.message} (repeated preparation request)`,{cause:__err});__seen.add(__k)}throw __err}})}):u;",
  }),
});

const getDoctorCompatEntry = (version) => {
  const key = typeof version === "string" ? version.trim() : "";
  if (!key || !Object.hasOwn(kDoctorCompatEntries, key)) return null;
  return kDoctorCompatEntries[key];
};

const toSourceBytes = (source) => {
  if (typeof source === "string") return Buffer.from(source, "utf8");
  if (Buffer.isBuffer(source)) return source;
  if (ArrayBuffer.isView(source)) {
    if (types.isSharedArrayBuffer(source.buffer)) {
      return Buffer.from(new Uint8Array(source.buffer, source.byteOffset, source.byteLength));
    }
    return Buffer.from(source.buffer, source.byteOffset, source.byteLength);
  }
  if (types.isArrayBuffer(source)) {
    return Buffer.from(source);
  }
  return null;
};

const sha256Hex = (data) => {
  const bytes = toSourceBytes(data);
  if (!bytes) return null;
  return createHash("sha256").update(bytes).digest("hex");
};

// OpenClaw #203442: reference restoration consults a different Doctor contract
// surface from the one prepared earlier in planConfigRepair. Wrap it in the
// upstream deferred-plugin and setup-preparation scopes (including custody and
// trust checks); fail closed on unexpected bytes and never suppress errors.
const patchDoctorConfigRepair = (source, { version = "2026.11.12" } = {}) => {
  const entry = getDoctorCompatEntry(version);
  if (!entry) {
    throw new Error(`Unsupported OpenClaw ${String(version || "unknown")} Doctor module; refusing compatibility shim`);
  }
  const bytes = toSourceBytes(source);
  const text = bytes ? bytes.toString("utf8") : null;
  if (
    !bytes ||
    sha256Hex(bytes) !== entry.sourceSha256 ||
    text.split(entry.originalStatement).length !== 2
  ) {
    throw new Error(`Unsupported OpenClaw ${entry.version} Doctor module; refusing compatibility shim`);
  }
  return entry.importPrefix + text.replace(entry.originalStatement, entry.patchedStatement);
};

const verifyDoctorCompatHelper = (source, { version = "2026.11.12" } = {}) => {
  const entry = getDoctorCompatEntry(version);
  if (!entry) {
    throw new Error(`Unsupported OpenClaw ${String(version || "unknown")} Doctor helper module; refusing compatibility shim`);
  }
  const bytes = toSourceBytes(source);
  if (!bytes || sha256Hex(bytes) !== entry.helperSha256) {
    throw new Error(`Unsupported OpenClaw ${entry.version} Doctor helper module; refusing compatibility shim`);
  }
};

const canonicalizePath = (filePath, { fsModule = fs } = {}) => {
  try {
    if (typeof fsModule.realpathSync === "function") {
      return fsModule.realpathSync(filePath);
    }
  } catch {}
  return path.resolve(filePath);
};

const readOpenclawPackageVersion = (packageDir, { fsModule = fs } = {}) => {
  try {
    const raw = readRegularFileBounded(path.join(packageDir, "package.json"), {
      fsModule,
      maxBytes: kPackageManifestMaxBytes,
    });
    const pkg = JSON.parse(raw);
    if (pkg?.name !== "openclaw") return null;
    const version = typeof pkg.version === "string" ? pkg.version.trim() : "";
    return version || null;
  } catch {
    return null;
  }
};

const hasCustomPackageMarker = (packageDir, { fsModule = fs } = {}) => {
  const markerPath = path.join(packageDir, kPackageOverrideMarkerName);
  try {
    if (typeof fsModule.lstatSync === "function") {
      fsModule.lstatSync(markerPath);
      return true;
    }
    return Boolean(fsModule.existsSync?.(markerPath));
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return false;
    return true;
  }
};

const readPinnedChunk = (filePath, { maxBytes, fsModule = fs }) => {
  try {
    const bytes = readRegularFileBounded(filePath, {
      fsModule,
      maxBytes,
      encoding: null,
    });
    return { ok: true, bytes };
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
      return { ok: false, kind: "missing" };
    }
    if (err?.code === "FILE_READ_LIMIT") {
      return { ok: false, kind: "too_large" };
    }
    return { ok: false, kind: "unreadable" };
  }
};

const findOpenclawPackageRootForFile = (filePath, { fsModule = fs } = {}) => {
  let dir = path.dirname(filePath);
  for (let depth = 0; depth < 5; depth += 1) {
    const version = readOpenclawPackageVersion(dir, { fsModule });
    if (version) return { packageDir: canonicalizePath(dir, { fsModule }), version };
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
};

const isExecutableFile = (candidate, { fsModule = fs } = {}) => {
  try {
    const stat = fsModule.statSync(candidate);
    if (!stat?.isFile?.()) return false;
    if (typeof fsModule.accessSync === "function" && fs.constants?.X_OK != null) {
      fsModule.accessSync(candidate, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
};

// Inspect the first executable `openclaw` on PATH. When it points inside an
// `openclaw` npm package (for example `node_modules/.bin/openclaw` or a
// custom PATH override), return that package directory. When it is a wrapper
// script outside any openclaw package (such as `/usr/local/bin/openclaw`),
// stop walking PATH and return null so callers fall back to the pinned build
// the wrapper delegates to.
const resolveOpenclawPackageFromPath = (pathValue, { fsModule = fs } = {}) => {
  const dirs = String(pathValue || "")
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, "openclaw");
    if (!isExecutableFile(candidate, { fsModule })) continue;
    const resolved = canonicalizePath(candidate, { fsModule });
    return findOpenclawPackageRootForFile(resolved, { fsModule });
  }
  return null;
};

// Symlink-following bounded manifest read for ancestor consumer package.json
// lookup: avoids hanging on FIFOs or loading unbounded files while still
// honoring symlinked consumer manifests.
const readBoundedTextFile = (
  filePath,
  { fsModule = fs, maxBytes = kPackageManifestMaxBytes } = {},
) => {
  if (
    fsModule.readFileSync !== fs.readFileSync ||
    typeof fsModule.openSync !== "function" ||
    typeof fsModule.fstatSync !== "function" ||
    typeof fsModule.readSync !== "function"
  ) {
    const text = fsModule.readFileSync(filePath, "utf8");
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw Object.assign(new Error("File exceeds the read limit"), {
        code: "FILE_READ_LIMIT",
        path: filePath,
      });
    }
    return text;
  }
  const fd = fsModule.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    const stat = fsModule.fstatSync(fd);
    if (!stat.isFile()) {
      throw Object.assign(new Error("Expected a regular file"), {
        code: "REGULAR_FILE_REQUIRED",
        path: filePath,
      });
    }
    if (!Number.isSafeInteger(stat.size) || stat.size < 0 || stat.size > maxBytes) {
      throw Object.assign(new Error("File exceeds the read limit"), {
        code: "FILE_READ_LIMIT",
        path: filePath,
      });
    }
    const buffer = Buffer.alloc(stat.size + 1);
    let count = 0;
    while (count < buffer.length) {
      const read = fsModule.readSync(fd, buffer, count, buffer.length - count, count);
      if (!read) break;
      count += read;
    }
    if (count > maxBytes || count !== stat.size) {
      throw Object.assign(new Error("File exceeds the read limit"), {
        code: "FILE_READ_LIMIT",
        path: filePath,
      });
    }
    return buffer.subarray(0, count).toString("utf8");
  } finally {
    fsModule.closeSync(fd);
  }
};

const resolveActiveOpenclawPackage = ({
  env = {},
  fsModule = fs,
  resolveInstallDir = null,
} = {}) => {
  const fromPath = resolveOpenclawPackageFromPath(env.PATH, { fsModule });
  if (fromPath) return fromPath;
  try {
    const { describeExecutingBuild } = require("./openclaw-build");
    const installDir =
      typeof resolveInstallDir === "function"
        ? resolveInstallDir()
        : require("./self-dependency").resolveSelfDependency({
            fsImpl: fsModule,
            readFile: (manifestPath) =>
              readBoundedTextFile(manifestPath, {
                fsModule,
                maxBytes: kPackageManifestMaxBytes,
              }),
          }).installDir;
    const build = describeExecutingBuild({ installDir, fsModule });
    if (build?.packageDir && build?.version) {
      return {
        packageDir: canonicalizePath(build.packageDir, { fsModule }),
        version: build.version,
      };
    }
  } catch {}
  return null;
};

const appendNodeImportOption = (existingNodeOptions, importFlag) => {
  const existing = typeof existingNodeOptions === "string" ? existingNodeOptions.trim() : "";
  if (!existing) return importFlag;
  const tokens = existing.split(/\s+/).filter(Boolean);
  if (tokens.includes(importFlag)) return existing;
  return `${existing} ${importFlag}`;
};

const resolveDoctorCompatEnv = ({
  env = {},
  openclawPackage = undefined,
  fsModule = fs,
  logger = console,
  hookPath = kDoctorHooksPath,
} = {}) => {
  const nextEnv = { ...env };
  delete nextEnv[kDoctorCompatRootEnvKey];
  delete nextEnv[kDoctorCompatVersionEnvKey];

  const pkg =
    openclawPackage !== undefined
      ? openclawPackage
      : resolveActiveOpenclawPackage({ env: nextEnv, fsModule });
  if (!pkg?.packageDir || !pkg?.version) {
    return { env: nextEnv, armed: false, reason: "no_package" };
  }

  const entry = getDoctorCompatEntry(pkg.version);
  if (!entry) {
    return { env: nextEnv, armed: false, reason: "version_not_targeted" };
  }

  const canonicalRoot = canonicalizePath(pkg.packageDir, { fsModule });
  if (hasCustomPackageMarker(canonicalRoot, { fsModule })) {
    logger?.log?.(
      `[alphaclaw] doctor compat: skipping ${entry.issue} shim for OpenClaw ${entry.version} (custom package marker ${kPackageOverrideMarkerName} present; passing through unmodified)`,
    );
    return { env: nextEnv, armed: false, reason: "custom_package" };
  }

  const targetPath = path.join(canonicalRoot, entry.relativeModulePath);
  const targetRead = readPinnedChunk(targetPath, { maxBytes: entry.sourceBytes, fsModule });
  if (!targetRead.ok) {
    if (targetRead.kind === "missing") {
      logger?.log?.(
        `[alphaclaw] doctor compat: skipping ${entry.issue} shim for OpenClaw ${entry.version} (expected stock module not present; passing through unmodified)`,
      );
      return { env: nextEnv, armed: false, reason: "module_missing" };
    }
    if (targetRead.kind === "too_large") {
      logger?.log?.(
        `[alphaclaw] doctor compat: skipping ${entry.issue} shim for OpenClaw ${entry.version} (module hash mismatch; custom or already-patched build, passing through unmodified)`,
      );
      return { env: nextEnv, armed: false, reason: "hash_mismatch" };
    }
    logger?.log?.(
      `[alphaclaw] doctor compat: skipping ${entry.issue} shim for OpenClaw ${entry.version} (could not read target module; passing through unmodified)`,
    );
    return { env: nextEnv, armed: false, reason: "module_unreadable" };
  }

  const sourceText = targetRead.bytes.toString("utf8");
  if (
    sha256Hex(targetRead.bytes) !== entry.sourceSha256 ||
    sourceText.split(entry.originalStatement).length !== 2
  ) {
    logger?.log?.(
      `[alphaclaw] doctor compat: skipping ${entry.issue} shim for OpenClaw ${entry.version} (module hash mismatch; custom or already-patched build, passing through unmodified)`,
    );
    return { env: nextEnv, armed: false, reason: "hash_mismatch" };
  }

  const helperPath = path.join(canonicalRoot, entry.relativeHelperPath);
  const helperRead = readPinnedChunk(helperPath, { maxBytes: entry.helperBytes, fsModule });
  if (!helperRead.ok) {
    if (helperRead.kind === "missing") {
      logger?.log?.(
        `[alphaclaw] doctor compat: skipping ${entry.issue} shim for OpenClaw ${entry.version} (expected stock helper module not present; passing through unmodified)`,
      );
      return { env: nextEnv, armed: false, reason: "module_missing" };
    }
    if (helperRead.kind === "too_large") {
      logger?.log?.(
        `[alphaclaw] doctor compat: skipping ${entry.issue} shim for OpenClaw ${entry.version} (helper module hash mismatch; custom or already-patched build, passing through unmodified)`,
      );
      return { env: nextEnv, armed: false, reason: "helper_hash_mismatch" };
    }
    logger?.log?.(
      `[alphaclaw] doctor compat: skipping ${entry.issue} shim for OpenClaw ${entry.version} (could not read helper module; passing through unmodified)`,
    );
    return { env: nextEnv, armed: false, reason: "helper_unreadable" };
  }

  if (sha256Hex(helperRead.bytes) !== entry.helperSha256) {
    logger?.log?.(
      `[alphaclaw] doctor compat: skipping ${entry.issue} shim for OpenClaw ${entry.version} (helper module hash mismatch; custom or already-patched build, passing through unmodified)`,
    );
    return { env: nextEnv, armed: false, reason: "helper_hash_mismatch" };
  }

  const resolvedHookPath = canonicalizePath(hookPath, { fsModule });
  const importFlag = `--import=${pathToFileURL(resolvedHookPath).href}`;

  nextEnv[kDoctorCompatRootEnvKey] = canonicalRoot;
  nextEnv[kDoctorCompatVersionEnvKey] = entry.version;
  nextEnv.NODE_OPTIONS = appendNodeImportOption(nextEnv.NODE_OPTIONS, importFlag);

  logger?.log?.(
    `[alphaclaw] doctor compat: arming ${entry.issue} shim for OpenClaw ${entry.version} (${canonicalRoot})`,
  );

  return {
    env: nextEnv,
    armed: true,
    reason: "armed",
    version: entry.version,
    issue: entry.issue,
  };
};

module.exports = {
  kDoctorCompatEntries,
  kDoctorCompatRootEnvKey,
  kDoctorCompatVersionEnvKey,
  kDoctorHooksPath,
  kPackageOverrideMarkerName,
  getDoctorCompatEntry,
  patchDoctorConfigRepair,
  verifyDoctorCompatHelper,
  readBoundedTextFile,
  resolveOpenclawPackageFromPath,
  resolveActiveOpenclawPackage,
  resolveDoctorCompatEnv,
};
