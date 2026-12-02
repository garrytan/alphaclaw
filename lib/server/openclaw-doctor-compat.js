const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const kDoctorCompatRootEnvKey = "ALPHACLAW_DOCTOR_COMPAT_ROOT";
const kDoctorCompatVersionEnvKey = "ALPHACLAW_DOCTOR_COMPAT_VERSION";
const kDoctorHooksPath = path.join(__dirname, "openclaw-doctor-hooks.mjs");

// Pinned stock OpenClaw module hashes for OpenClaw #203442 compatibility.
// Only published stock builds are listed here: custom/rebuilt packages (such
// as ALPHACLAW_OPENCLAW_PACKAGES overrides) or already-patched installs miss
// the pre-arming SHA-256 check and pass through unmodified with a log note.
const kDoctorCompatEntries = Object.freeze({
  "2026.11.12": Object.freeze({
    version: "2026.11.12",
    issue: "openclaw/openclaw#203442",
    relativeModulePath: "dist/automatic-config-repair-O6pE635A.mjs",
    relativeHelperPath: "dist/plugin-setup-module-ClPG_aI5.mjs",
    sourceSha256: "0c267fdb262dda9d28bd845094357dc5e7d9cd2a886f25509434c53de5d00285",
    importPrefix: 'import{a as __alphaclawPreparedRead,t as __alphaclawPrepErr}from"./plugin-setup-module-ClPG_aI5.mjs";',
    originalStatement: "const d=t?restoreDoctorConfigEnvRefs(u,prepareDoctorConfigReferenceSource(e)):u;",
    patchedStatement: "const d=t?await withPluginContracts(()=>{const __seen=new Set;return __alphaclawPreparedRead(()=>{try{return restoreDoctorConfigEnvRefs(u,prepareDoctorConfigReferenceSource(e))}catch(__err){if(__err instanceof __alphaclawPrepErr){const __k=`${__err.record?.id}\0${__err.source}\0${__err.rootDir}\0${__err.stateOperations}`;if(__seen.has(__k))throw new Error(__err.message,{cause:__err});__seen.add(__k)}throw __err}})}):u;",
  }),
});

const getDoctorCompatEntry = (version) => {
  const key = typeof version === "string" ? version.trim() : "";
  if (!key || !Object.hasOwn(kDoctorCompatEntries, key)) return null;
  return kDoctorCompatEntries[key];
};

const decodeModuleSource = (source) => {
  if (typeof source === "string") return source;
  if (Buffer.isBuffer(source)) return source.toString("utf8");
  if (source instanceof Uint8Array) {
    return Buffer.from(source.buffer, source.byteOffset, source.byteLength).toString("utf8");
  }
  return String(source);
};

const sha256Hex = (text) => createHash("sha256").update(text).digest("hex");

// OpenClaw #203442: reference restoration consults a different Doctor contract
// surface from the one prepared earlier in planConfigRepair. Wrap it in the
// upstream deferred-plugin and setup-preparation scopes (including custody and
// trust checks); fail closed on unexpected bytes and never suppress errors.
const patchDoctorConfigRepair = (source, { version = "2026.11.12" } = {}) => {
  const entry = getDoctorCompatEntry(version);
  if (!entry) {
    throw new Error(`Unsupported OpenClaw ${String(version || "unknown")} Doctor module; refusing compatibility shim`);
  }
  const text = decodeModuleSource(source);
  if (
    sha256Hex(text) !== entry.sourceSha256 ||
    text.split(entry.originalStatement).length !== 2
  ) {
    throw new Error(`Unsupported OpenClaw ${entry.version} Doctor module; refusing compatibility shim`);
  }
  return entry.importPrefix + text.replace(entry.originalStatement, entry.patchedStatement);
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
    const pkg = JSON.parse(fsModule.readFileSync(path.join(packageDir, "package.json"), "utf8"));
    if (pkg?.name !== "openclaw") return null;
    const version = typeof pkg.version === "string" ? pkg.version.trim() : "";
    return version || null;
  } catch {
    return null;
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
        : require("./self-dependency").resolveSelfDependency({ fsImpl: fsModule }).installDir;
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

  const targetPath = path.join(pkg.packageDir, entry.relativeModulePath);
  const helperPath = path.join(pkg.packageDir, entry.relativeHelperPath);
  if (!fsModule.existsSync(targetPath) || !fsModule.existsSync(helperPath)) {
    logger?.log?.(
      `[alphaclaw] doctor compat: skipping ${entry.issue} shim for OpenClaw ${entry.version} (expected stock module not present; passing through unmodified)`,
    );
    return { env: nextEnv, armed: false, reason: "module_missing" };
  }

  let source;
  try {
    source = fsModule.readFileSync(targetPath, "utf8");
  } catch {
    logger?.log?.(
      `[alphaclaw] doctor compat: skipping ${entry.issue} shim for OpenClaw ${entry.version} (could not read target module; passing through unmodified)`,
    );
    return { env: nextEnv, armed: false, reason: "module_unreadable" };
  }

  if (
    sha256Hex(source) !== entry.sourceSha256 ||
    source.split(entry.originalStatement).length !== 2
  ) {
    logger?.log?.(
      `[alphaclaw] doctor compat: skipping ${entry.issue} shim for OpenClaw ${entry.version} (module hash mismatch; custom or already-patched build, passing through unmodified)`,
    );
    return { env: nextEnv, armed: false, reason: "hash_mismatch" };
  }

  const canonicalRoot = canonicalizePath(pkg.packageDir, { fsModule });
  const resolvedHookPath = canonicalizePath(hookPath, { fsModule });
  const importFlag = `--import=${pathToFileURL(resolvedHookPath).href}`;

  nextEnv[kDoctorCompatRootEnvKey] = canonicalRoot;
  nextEnv[kDoctorCompatVersionEnvKey] = entry.version;
  nextEnv.NODE_OPTIONS = appendNodeImportOption(nextEnv.NODE_OPTIONS, importFlag);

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
  getDoctorCompatEntry,
  patchDoctorConfigRepair,
  resolveOpenclawPackageFromPath,
  resolveActiveOpenclawPackage,
  resolveDoctorCompatEnv,
};
