const path = require("path");
const { isValidImportTempDir } = require("./import-temp");
const {
  normalizeHookPath,
  normalizeTransformModulePath,
} = require("./import-config");
const {
  getCanonicalEnvVarForConfigPath,
  getEnvRefName,
  isAlreadyEnvRef,
} = require("./secret-detector");
const { resolveImportPathWithinBase } = require("./import-path");
const { writeFileAtomic } = require("../../utils/safe-file");
const { isPathInsideRoot } = require("../../utils/safe-path");
const { invalidateOpenclawConfigCache } = require("../../openclaw-config");

const kMaxSymlinkHops = 40;

const kEnvVarNamePattern = /^[A-Z_][A-Z0-9_]*$/;

const isValidTempDir = (tempDir) => isValidImportTempDir(tempDir);

const kTransformsRoot = path.join("hooks", "transforms");
const kTransformsBackupRoot = path.join(kTransformsRoot, "_backup");

const kReplaceableBootstrapPaths = [
  ".env",
  ".alphaclaw",
  "gogcli",
  path.join("workspace", "hooks", "bootstrap"),
  path.join("skills", "gog-cli"),
];

const removeIfExists = (fs, targetPath) => {
  try {
    if (fs.existsSync(targetPath)) {
      fs.rmSync(targetPath, { recursive: true, force: true });
    }
  } catch {}
};

const removeEmptyParents = (fs, rootDir, targetPath) => {
  let current = path.dirname(targetPath);
  while (current.startsWith(rootDir) && current !== rootDir) {
    try {
      const entries = fs.readdirSync(current);
      if (entries.length > 0) break;
      fs.rmSync(current, { recursive: true, force: true });
      current = path.dirname(current);
    } catch {
      break;
    }
  }
};

const cleanupBootstrapArtifacts = (fs, openclawDir) => {
  for (const relPath of kReplaceableBootstrapPaths) {
    const absolutePath = path.join(openclawDir, relPath);
    removeIfExists(fs, absolutePath);
    removeEmptyParents(fs, openclawDir, absolutePath);
  }
};

const getDirectoryEntryName = (entry) => {
  if (typeof entry === "string") return entry;
  if (entry && typeof entry.name === "string") return entry.name;
  return "";
};

const assertSafeImportSubdir = (fs, tempDir, sourceSubdir) => {
  if (typeof sourceSubdir !== "string" || path.isAbsolute(sourceSubdir)) {
    throw new Error(`Refusing import sourceSubdir escaping temp directory: ${sourceSubdir}`);
  }
  const splitPattern = process.platform === "win32" ? /[\\/]+/ : /\/+/;
  const segments = sourceSubdir.split(splitPattern).filter((s) => s && s !== ".");
  if (segments.some((s) => s === "..")) {
    throw new Error(`Refusing import sourceSubdir escaping temp directory: ${sourceSubdir}`);
  }
  const resolvedTempDir = path.resolve(tempDir);
  let current = resolvedTempDir;
  for (const segment of segments) {
    current = path.join(current, segment);
    if (!isPathInsideRoot(current, resolvedTempDir)) {
      throw new Error(`Refusing import sourceSubdir escaping temp directory: ${sourceSubdir}`);
    }
    if (typeof fs.lstatSync === "function") {
      let stat = null;
      try {
        stat = fs.lstatSync(current);
      } catch (error) {
        if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
          return path.join(resolvedTempDir, sourceSubdir);
        }
        throw error;
      }
      if (stat?.isSymbolicLink?.()) {
        throw new Error(`Refusing symlink escaping import root: ${current}`);
      }
    }
  }
  if (fs.existsSync(current)) {
    const canonicalTempDir = resolveNativeRealpath(fs, resolvedTempDir);
    const canonicalSourceDir = resolveNativeRealpath(fs, current);
    if (!isPathInsideRoot(canonicalSourceDir, canonicalTempDir)) {
      throw new Error(`Refusing symlink escaping import root: ${current}`);
    }
  }
  return current;
};

const promoteCloneToTarget = ({
  fs,
  tempDir,
  targetDir,
  sourceSubdir = "",
  cleanupBootstrap = false,
}) => {
  if (!isValidTempDir(tempDir)) {
    return { ok: false, error: "Invalid temp directory" };
  }

  let sourceDir = tempDir;

  try {
    if (sourceSubdir) {
      sourceDir = assertSafeImportSubdir(fs, tempDir, sourceSubdir);
    }
    if (!fs.existsSync(sourceDir)) {
      return { ok: false, error: "Import source directory not found" };
    }
    assertImportTreeSymlinksSafe(fs, sourceDir);
    if (fs.existsSync(targetDir)) {
      if (cleanupBootstrap) {
        cleanupBootstrapArtifacts(fs, targetDir);
      }
      const existingEntries = fs.readdirSync(targetDir);
      if (existingEntries.length > 0) {
        promoteCloneContentsToExistingTarget({ fs, sourceDir, targetDir });
        if (sourceDir !== tempDir) {
          fs.rmSync(tempDir, { recursive: true, force: true });
        }
        console.log(`[import] Merged ${sourceDir} into ${targetDir}`);
        return { ok: true };
      }
      fs.rmSync(targetDir, { recursive: true, force: true });
    }
    fs.mkdirSync(path.dirname(targetDir), { recursive: true });
    fs.renameSync(sourceDir, targetDir);
    if (sourceDir !== tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
    console.log(`[import] Promoted ${sourceDir} to ${targetDir}`);
    return { ok: true };
  } catch (e) {
    // Cross-device rename falls back to copy
    if (e.code === "EXDEV") {
      try {
        copyDirRecursive(fs, sourceDir, targetDir, sourceDir);
        fs.rmSync(tempDir, { recursive: true, force: true });
        console.log(
          `[import] Copied ${sourceDir} to ${targetDir} (cross-device)`,
        );
        return { ok: true };
      } catch (copyErr) {
        try {
          fs.rmSync(targetDir, { recursive: true, force: true });
        } catch {}
        return { ok: false, error: `Failed to copy clone: ${copyErr.message}` };
      }
    }
    return { ok: false, error: `Failed to promote clone: ${e.message}` };
  }
};

const resolveNativeRealpath = (fs, targetPath) => {
  const realpathFn =
    typeof fs.realpathSync?.native === "function"
      ? fs.realpathSync.native
      : typeof fs.realpathSync === "function"
        ? fs.realpathSync
        : null;
  if (!realpathFn) return path.resolve(targetPath);
  return realpathFn(targetPath);
};

const assertSymlinkWithinRoot = (fs, srcPath, stagingRoot) => {
  const resolvedRoot = path.resolve(stagingRoot);
  let canonicalRoot = resolvedRoot;
  try {
    canonicalRoot = resolveNativeRealpath(fs, resolvedRoot);
  } catch {
    canonicalRoot = resolvedRoot;
  }
  const initialTarget = fs.readlinkSync(srcPath);
  if (!initialTarget || path.isAbsolute(initialTarget)) {
    throw new Error(`Refusing symlink escaping import root: ${srcPath}`);
  }
  const srcParentResolved = path.resolve(path.dirname(srcPath));
  let current = srcParentResolved;
  try {
    current = resolveNativeRealpath(fs, srcParentResolved);
  } catch {
    const relParent = path.relative(resolvedRoot, srcParentResolved);
    if (!relParent || relParent === ".") {
      current = canonicalRoot;
    } else if (relParent.startsWith("..") || path.isAbsolute(relParent)) {
      throw new Error(`Refusing symlink escaping import root: ${srcPath}`);
    } else {
      current = path.join(canonicalRoot, relParent);
    }
  }
  if (!isPathInsideRoot(current, canonicalRoot)) {
    throw new Error(`Refusing symlink escaping import root: ${srcPath}`);
  }

  // Segment-by-segment resolution: never collapse `..` lexically across an
  // intermediate symlink (e.g. a/sub -> .. with a/escape -> sub/../secret),
  // split only on the platform separator so POSIX literal backslashes stay
  // inside their single filename segment, and check lstatSync on every segment
  // even after a missing-dir + `..` step back into an existing directory.
  const kSymlinkSplitPattern =
    process.platform === "win32" ? /[\\/]+/ : /\/+/;
  const queue = initialTarget.split(kSymlinkSplitPattern);
  let hops = 0;
  while (queue.length > 0) {
    const segment = queue.shift();
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (current === canonicalRoot) {
        throw new Error(`Refusing symlink escaping import root: ${srcPath}`);
      }
      current = path.dirname(current);
      if (!isPathInsideRoot(current, canonicalRoot)) {
        throw new Error(`Refusing symlink escaping import root: ${srcPath}`);
      }
      continue;
    }
    const candidate = path.join(current, segment);
    if (!isPathInsideRoot(candidate, canonicalRoot)) {
      throw new Error(`Refusing symlink escaping import root: ${srcPath}`);
    }
    if (typeof fs.lstatSync === "function") {
      let stat = null;
      try {
        stat = fs.lstatSync(candidate);
      } catch (error) {
        if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") {
          throw error;
        }
        current = candidate;
        continue;
      }
      if (stat?.isSymbolicLink?.()) {
        hops += 1;
        if (hops > kMaxSymlinkHops) {
          throw new Error(`Refusing symlink with too many indirections: ${srcPath}`);
        }
        const nestedTarget = fs.readlinkSync(candidate);
        if (!nestedTarget || path.isAbsolute(nestedTarget)) {
          throw new Error(`Refusing symlink escaping import root: ${srcPath}`);
        }
        const nestedSegments = nestedTarget.split(kSymlinkSplitPattern);
        queue.unshift(...nestedSegments);
        continue;
      }
    }
    current = candidate;
  }

  if (typeof fs.realpathSync?.native === "function") {
    try {
      const realTarget = fs.realpathSync.native(srcPath);
      if (!isPathInsideRoot(realTarget, canonicalRoot)) {
        throw new Error(`Refusing symlink escaping import root: ${srcPath}`);
      }
    } catch (error) {
      if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") {
        throw error;
      }
    }
  }
  return initialTarget;
};

const assertImportTreeSymlinksSafe = (fs, rootDir, currentDir = rootDir) => {
  if (typeof fs.readdirSync !== "function") return;
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  for (const entry of entries || []) {
    const entryName = getDirectoryEntryName(entry);
    if (!entryName) continue;
    const entryPath = path.join(currentDir, entryName);
    if (entry && typeof entry === "object" && typeof entry.isSymbolicLink === "function") {
      if (entry.isSymbolicLink()) {
        assertSymlinkWithinRoot(fs, entryPath, rootDir);
      } else if (entry.isDirectory?.()) {
        assertImportTreeSymlinksSafe(fs, rootDir, entryPath);
      }
      continue;
    }
    if (typeof fs.lstatSync === "function") {
      let stat = null;
      try {
        stat = fs.lstatSync(entryPath);
      } catch {
        continue;
      }
      if (stat?.isSymbolicLink?.()) {
        assertSymlinkWithinRoot(fs, entryPath, rootDir);
      } else if (stat?.isDirectory?.()) {
        assertImportTreeSymlinksSafe(fs, rootDir, entryPath);
      }
    }
  }
};

const copySymlinkSafely = (fs, srcPath, destPath, stagingRoot) => {
  const linkTarget = assertSymlinkWithinRoot(fs, srcPath, stagingRoot);
  fs.symlinkSync(linkTarget, destPath);
};

const copyDirRecursive = (fs, src, dest, rootDir = src) => {
  fs.mkdirSync(dest, { recursive: true });
  const entries = fs.readdirSync(src, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isSymbolicLink?.()) {
      copySymlinkSafely(fs, srcPath, destPath, rootDir);
    } else if (entry.isDirectory()) {
      copyDirRecursive(fs, srcPath, destPath, rootDir);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
};

const toPosixPath = (value) => String(value || "").replace(/\\/g, "/");
const ensureRelativeImportPath = (value) => {
  const normalized = toPosixPath(value);
  if (normalized.startsWith(".")) return normalized;
  return `./${normalized}`;
};
const pathExists = (fs, targetPath) => {
  try {
    return fs.existsSync(targetPath);
  } catch {
    return false;
  }
};

const resolveExtractionTargetPath = (baseDir, file, fsModule = null) =>
  resolveImportPathWithinBase(baseDir, file, fsModule);
const isConfigPathIndex = (segment) => /^\d+$/.test(String(segment || ""));
const setConfigValueAtPath = ({
  root,
  dotPath,
  expectedValue,
  nextValue,
}) => {
  const pathSegments = String(dotPath || "")
    .split(".")
    .filter(Boolean);
  if (!root || typeof root !== "object" || pathSegments.length === 0) {
    return false;
  }

  let current = root;
  for (let index = 0; index < pathSegments.length - 1; index += 1) {
    const segment = pathSegments[index];
    const nextNode = isConfigPathIndex(segment)
      ? current?.[Number(segment)]
      : current?.[segment];
    if (!nextNode || typeof nextNode !== "object") {
      return false;
    }
    current = nextNode;
  }

  const lastSegment = pathSegments[pathSegments.length - 1];
  const targetKey = isConfigPathIndex(lastSegment)
    ? Number(lastSegment)
    : lastSegment;
  if (typeof current?.[targetKey] !== "string") return false;
  if (current[targetKey] !== expectedValue) return false;
  current[targetKey] = nextValue;
  return true;
};
const movePath = (fs, src, dest, rootDir = path.dirname(src)) => {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try {
    fs.renameSync(src, dest);
    return;
  } catch (error) {
    if (error?.code !== "EXDEV") throw error;
  }
  const stats =
    typeof fs.lstatSync === "function" ? fs.lstatSync(src) : fs.statSync(src);
  if (stats.isSymbolicLink?.()) {
    copySymlinkSafely(fs, src, dest, rootDir);
    fs.rmSync(src, { force: true });
    return;
  }
  if (stats.isDirectory()) {
    copyDirRecursive(fs, src, dest, rootDir);
    fs.rmSync(src, { recursive: true, force: true });
    return;
  }
  fs.copyFileSync(src, dest);
  fs.rmSync(src, { force: true });
};
const promoteCloneContentsToExistingTarget = ({ fs, sourceDir, targetDir }) => {
  assertImportTreeSymlinksSafe(fs, sourceDir);
  fs.mkdirSync(targetDir, { recursive: true });
  const sourceEntries = fs.readdirSync(sourceDir, { withFileTypes: true });
  for (const entry of sourceEntries) {
    const entryName = getDirectoryEntryName(entry);
    if (!entryName) continue;
    const sourcePath = path.join(sourceDir, entryName);
    const targetPath = path.join(targetDir, entryName);
    removeIfExists(fs, targetPath);
    movePath(fs, sourcePath, targetPath, sourceDir);
  }
  fs.rmSync(sourceDir, { recursive: true, force: true });
};
const buildTransformShim = (targetImportPath) =>
  [
    `export { default } from ${JSON.stringify(targetImportPath)};`,
    `export * from ${JSON.stringify(targetImportPath)};`,
    "",
  ].join("\n");

const alignHookTransforms = ({ fs, baseDir, configFiles = [] }) => {
  const movedRoots = new Map();
  let alignedCount = 0;

  for (const configFile of configFiles) {
    const fullConfigPath = path.join(baseDir, configFile);
    let cfg = null;
    try {
      cfg = JSON.parse(fs.readFileSync(fullConfigPath, "utf8"));
    } catch {
      continue;
    }
    const mappings = Array.isArray(cfg?.hooks?.mappings)
      ? cfg.hooks.mappings
      : [];
    let changed = false;

    mappings.forEach((mapping, index) => {
      const hookPath = normalizeHookPath(mapping?.match?.path);
      const actualModule = normalizeTransformModulePath(
        mapping?.transform?.module,
      );
      if (!hookPath) return;
      if (mapping?.match?.path !== hookPath) {
        mappings[index] = {
          ...mapping,
          match: {
            ...(mapping?.match || {}),
            path: hookPath,
          },
        };
        changed = true;
      }
      if (!actualModule) return;

      const expectedModule = `${hookPath}/${hookPath}-transform.mjs`;
      if (actualModule === expectedModule) return;

      const actualRelativePath = path.join(kTransformsRoot, actualModule);
      const expectedRelativePath = path.join(kTransformsRoot, expectedModule);
      // Containment (H3): match.path / transform.module come from the imported
      // config (untrusted). Without this, a `../` module path moves a host file
      // into _backup (arb read/exfil) and writes a shim outside baseDir (arb
      // write) — both of which git then syncs. Reject any escaping path.
      const actualAbsolutePath = resolveImportPathWithinBase(
        baseDir,
        actualRelativePath,
        fs,
      );
      const expectedAbsolutePath = resolveImportPathWithinBase(
        baseDir,
        expectedRelativePath,
        fs,
      );
      if (!actualAbsolutePath || !expectedAbsolutePath) return;
      if (!pathExists(fs, actualAbsolutePath)) return;

      const actualParts = actualModule.split("/").filter(Boolean);
      const sourceRootRelativePath =
        actualParts.length > 1
          ? path.join(kTransformsRoot, actualParts[0])
          : actualRelativePath;
      const sourceRootAbsolutePath = resolveImportPathWithinBase(
        baseDir,
        sourceRootRelativePath,
        fs,
      );
      const backupRootRelativePath = path.join(
        kTransformsBackupRoot,
        sourceRootRelativePath.slice(kTransformsRoot.length + 1),
      );
      const backupRootAbsolutePath = resolveImportPathWithinBase(
        baseDir,
        backupRootRelativePath,
        fs,
      );
      if (!sourceRootAbsolutePath || !backupRootAbsolutePath) return;

      if (!movedRoots.has(sourceRootAbsolutePath)) {
        if (
          !pathExists(fs, backupRootAbsolutePath) &&
          pathExists(fs, sourceRootAbsolutePath)
        ) {
          movePath(fs, sourceRootAbsolutePath, backupRootAbsolutePath, baseDir);
        }
        movedRoots.set(sourceRootAbsolutePath, backupRootAbsolutePath);
      }

      const backupActualAbsolutePath = path.join(
        movedRoots.get(sourceRootAbsolutePath),
        path.relative(sourceRootAbsolutePath, actualAbsolutePath),
      );

      fs.mkdirSync(path.dirname(expectedAbsolutePath), { recursive: true });
      const shimImportPath = ensureRelativeImportPath(
        path.relative(
          path.dirname(expectedAbsolutePath),
          backupActualAbsolutePath,
        ),
      );
      writeFileAtomic(
        expectedAbsolutePath,
        buildTransformShim(shimImportPath),
        { fsModule: fs },
      );

      const currentMapping = mappings[index] || mapping;
      mappings[index] = {
        ...currentMapping,
        transform: {
          ...(currentMapping?.transform || {}),
          module: expectedModule,
        },
      };
      changed = true;
      alignedCount += 1;
    });

    if (changed) {
      writeFileAtomic(fullConfigPath, JSON.stringify(cfg, null, 2), {
        fsModule: fs,
        mode: 0o600,
      });
      invalidateOpenclawConfigCache(fullConfigPath);
    }
  }

  return { alignedCount };
};

const applySecretExtraction = ({ fs, baseDir, approvedSecrets }) => {
  const envVars = [];
  const rewriteMap = new Map();

  for (const secret of approvedSecrets) {
    const envVar = String(secret.suggestedEnvVar || "").trim();
    const value = String(secret.value || "").trim();
    if (!envVar || !value || !kEnvVarNamePattern.test(envVar)) continue;

    envVars.push({ key: envVar, value });

    if (secret.file && !secret.file.startsWith(".env")) {
      const fullPath = resolveExtractionTargetPath(baseDir, secret.file, fs);
      if (!fullPath) continue;
      if (!rewriteMap.has(fullPath)) {
        rewriteMap.set(fullPath, []);
      }
      rewriteMap.get(fullPath).push({
        configPath: secret.configPath,
        value,
        envRef: `\${${envVar}}`,
        relativeFile: secret.file,
      });
    }
  }

  for (const [fullPath, replacements] of rewriteMap) {
    try {
      let content = fs.readFileSync(fullPath, "utf8");
      let parsed = null;
      try {
        parsed = JSON.parse(content);
      } catch {}
      const sorted = [...replacements].sort(
        (a, b) => b.value.length - a.value.length,
      );
      let structuredChanged = false;
      if (parsed && typeof parsed === "object") {
        for (const { configPath, value, envRef } of sorted) {
          if (
            setConfigValueAtPath({
              root: parsed,
              dotPath: configPath,
              expectedValue: value,
              nextValue: envRef,
            })
          ) {
            structuredChanged = true;
          }
        }
      }
      if (structuredChanged) {
        content = JSON.stringify(parsed, null, 2);
      }
      for (const { value, envRef } of sorted) {
        const secretJson = JSON.stringify(value);
        const envRefJson = JSON.stringify(envRef);
        content = content.replace(
          new RegExp(secretJson.replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&"), "g"),
          envRefJson,
        );
      }
      writeFileAtomic(fullPath, content, { fsModule: fs, mode: 0o600 });
      invalidateOpenclawConfigCache(fullPath);
      console.log(
        `[import] Rewrote secrets in ${replacements[0]?.relativeFile || fullPath}`,
      );
    } catch (e) {
      console.error(`[import] Rewrite error for ${fullPath}: ${e.message}`);
    }
  }

  return { envVars };
};

const remapEnvVars = (envVars, renameMap) => {
  const mapped = [];
  for (const entry of envVars) {
    const key = String(entry?.key || "").trim();
    if (!key) continue;
    const nextKey = renameMap.get(key) || key;
    const existing = mapped.find((item) => item.key === nextKey);
    if (existing) {
      existing.value = entry.value;
    } else {
      mapped.push({ key: nextKey, value: entry.value });
    }
  }
  return mapped;
};

const canonicalizeConfigEnvRefs = ({ fs, baseDir, configFiles = [], envVars = [] }) => {
  const renameMap = new Map();
  let rewrittenRefs = 0;

  const rewriteNode = (node, parentPath = "") => {
    if (!node || typeof node !== "object") return false;
    let changed = false;
    for (const [key, value] of Object.entries(node)) {
      const dotPath = parentPath ? `${parentPath}.${key}` : key;
      if (typeof value === "string" && isAlreadyEnvRef(value)) {
        const currentEnvRef = getEnvRefName(value);
        const canonicalEnvVar = getCanonicalEnvVarForConfigPath(dotPath);
        if (canonicalEnvVar && currentEnvRef && currentEnvRef !== canonicalEnvVar) {
          node[key] = `\${${canonicalEnvVar}}`;
          renameMap.set(currentEnvRef, canonicalEnvVar);
          rewrittenRefs += 1;
          changed = true;
        }
        continue;
      }
      if (value && typeof value === "object") {
        changed = rewriteNode(value, dotPath) || changed;
      }
    }
    return changed;
  };

  for (const configFile of configFiles) {
    const fullPath = resolveExtractionTargetPath(baseDir, configFile, fs);
    if (!fullPath) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(fullPath, "utf8"));
      if (!parsed || typeof parsed !== "object") continue;
      const changed = rewriteNode(parsed);
      if (changed) {
        writeFileAtomic(fullPath, JSON.stringify(parsed, null, 2), {
          fsModule: fs,
          mode: 0o600,
        });
        invalidateOpenclawConfigCache(fullPath);
      }
    } catch {}
  }

  return {
    envVars: remapEnvVars(envVars, renameMap),
    rewrittenRefs,
    renamedEnvVars: renameMap.size,
  };
};

module.exports = {
  promoteCloneToTarget,
  alignHookTransforms,
  applySecretExtraction,
  canonicalizeConfigEnvRefs,
  isValidTempDir,
};
