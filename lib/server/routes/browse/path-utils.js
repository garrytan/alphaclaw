const fs = require("fs");
const path = require("path");
const { resolveContainedPath } = require("../../utils/safe-path");

const normalizeRelativePath = (inputPath) => {
  const rawPath = String(inputPath || "").trim();
  if (!rawPath) return "";
  return rawPath.replace(/\\/g, "/").replace(/^\/+/, "");
};

const normalizePolicyPath = (inputPath) =>
  String(inputPath || "")
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .trim()
    .toLowerCase();

const kSecretBrowseDirRoots = [
  ".alphaclaw",
  "credentials",
  "devices",
  "circleback",
  "gogcli/credentials",
  "gogcli/keyring",
  "usage-spool",
  "trace-state",
];
const kProtectedBrowseRootDirs = new Set([
  ".alphaclaw",
  "credentials",
  "devices",
  "state",
  "workspace-bobochang-kid",
]);
const kSecretBrowseFilePrefixes = [
  "gogcli/credentials",
];
const kSecretBrowseExactFiles = new Set(["openclaw.json", "gh/hosts.yml"]);
const kProtectedConfigBrowsePaths = new Set([
  "openclaw.json",
  "alphaclaw.json",
  "devices/paired.json",
]);
const kProtectedSecretAncestorDirs = new Set([
  "gh",
  "state",
  "gogcli",
  "agents",
]);
const kAgentAncestorDirPattern = /^agents\/[^/]+(?:\/agent)?$/;
const kAuthProfilesPattern =
  /^agents\/[^/]+\/agent\/(?:auth-profiles|auth)\.json/;
const kOpenclawSqliteBasenamePattern =
  /^openclaw(?:-agent)?\.sqlite(?:-(?:wal|shm|journal))?(?:\.bak.*)?$/;
const kUsageLedgerSqliteBasenamePattern =
  /^usage\.sqlite(?:-(?:wal|shm|journal))?(?:\.bak.*)?$/;
const kUsageSpoolSegmentPattern = /(?:^|\/)usage-spool(?:\/|$)/;
const kTraceStateSegmentPattern = /(?:^|\/)trace-state(?:\/|$)/;
const kTraceKeyBasenamePattern = /^\.(?:echo-hmac-key|trace-key)(?:\..+)?$/;

const normalizeBrowseCandidatePath = (rawPath) => {
  let candidate = String(rawPath || "").replace(/\\/g, "/").trim();
  while (candidate.startsWith("./") || candidate.startsWith("/")) {
    candidate = candidate.startsWith("./") ? candidate.slice(2) : candidate.slice(1);
  }
  candidate = path.posix.normalize(candidate).replace(/\/+$/, "").toLowerCase();
  return candidate === "." ? "" : candidate;
};

const matchesRotatedConfigVariant = (candidate, filePath) =>
  candidate === filePath ||
  candidate.startsWith(`${filePath}.bak`) ||
  candidate === `${filePath}.last-good` ||
  candidate.startsWith(`${filePath}.last-good.`) ||
  candidate === `${filePath}.corrupt` ||
  candidate.startsWith(`${filePath}.corrupt.`) ||
  candidate === `${filePath}.clobbered` ||
  candidate.startsWith(`${filePath}.clobbered.`) ||
  candidate.startsWith(`${filePath}.pre-doctor`) ||
  candidate.startsWith(`${filePath}.medic-`) ||
  candidate.startsWith(`${filePath}.medic.`) ||
  candidate.startsWith(`${filePath}.pre-`) ||
  candidate.startsWith(`${filePath}.tmp`) ||
  (candidate.startsWith(`${filePath}.`) && /\.tmp(?:$|[.-])/.test(candidate));

const isUsageLedgerBrowsePath = (rawPath) => {
  const candidate = normalizeBrowseCandidatePath(rawPath);
  if (!candidate) return false;
  if (kUsageSpoolSegmentPattern.test(candidate)) return true;
  const basename = path.posix.basename(candidate);
  return kUsageLedgerSqliteBasenamePattern.test(basename);
};

const isTraceStateBrowsePath = (rawPath) => {
  const candidate = normalizeBrowseCandidatePath(rawPath);
  if (!candidate) return false;
  if (kTraceStateSegmentPattern.test(candidate)) return true;
  const basename = path.posix.basename(candidate);
  return kTraceKeyBasenamePattern.test(basename);
};

const isSecretBearingBrowsePath = (rawPath) => {
  const candidate = normalizeBrowseCandidatePath(rawPath);
  if (!candidate) return false;
  if (candidate === ".." || candidate.startsWith("../")) return true;
  if (
    kSecretBrowseDirRoots.some(
      (dir) => candidate === dir || candidate.startsWith(`${dir}/`),
    )
  ) {
    return true;
  }
  if (kSecretBrowseFilePrefixes.some((prefix) => candidate.startsWith(prefix))) {
    return true;
  }
  for (const file of kSecretBrowseExactFiles) {
    if (matchesRotatedConfigVariant(candidate, file)) {
      return true;
    }
  }
  if (kAuthProfilesPattern.test(candidate)) return true;
  if (isUsageLedgerBrowsePath(candidate)) return true;
  if (isTraceStateBrowsePath(candidate)) return true;
  const basename = path.posix.basename(candidate);
  return kOpenclawSqliteBasenamePattern.test(basename);
};

const isProtectedConfigBrowsePath = (rawPath) => {
  const candidate = normalizeBrowseCandidatePath(rawPath);
  if (!candidate) return false;
  for (const protectedPath of kProtectedConfigBrowsePaths) {
    if (matchesRotatedConfigVariant(candidate, protectedPath)) return true;
  }
  return false;
};

const isProtectedExtensionBrowsePath = (rawPath) => {
  const candidate = normalizeBrowseCandidatePath(rawPath);
  if (!candidate) return false;
  if (candidate === "extensions" || candidate.startsWith("extensions/")) {
    return true;
  }
  if (candidate === ".openclaw" || candidate.endsWith("/.openclaw")) {
    return true;
  }
  const segments = candidate.split("/").filter(Boolean);
  return segments.some(
    (segment, index) =>
      segment === ".openclaw" && segments[index + 1] === "extensions",
  );
};

const isProtectedBrowseRootDir = (rawPath) => {
  const candidate = normalizeBrowseCandidatePath(rawPath);
  if (!candidate) return false;
  for (const dir of kProtectedBrowseRootDirs) {
    if (candidate === dir || candidate.startsWith(`${dir}/`)) return true;
  }
  return false;
};

const isProtectedSecretAncestorDir = (rawPath) => {
  const candidate = normalizeBrowseCandidatePath(rawPath);
  if (!candidate) return false;
  return (
    kProtectedSecretAncestorDirs.has(candidate) ||
    kAgentAncestorDirPattern.test(candidate)
  );
};

const isProtectedSecretOrAncestorBrowsePath = (rawPath) =>
  isSecretBearingBrowsePath(rawPath) || isProtectedSecretAncestorDir(rawPath);

const isBobochangProtectedBrowsePath = (rawPath) => {
  const candidate = normalizeBrowseCandidatePath(rawPath);
  if (!candidate) return false;
  if (
    candidate === "workspace-bobochang-kid" ||
    candidate.startsWith("workspace-bobochang-kid/")
  ) {
    return true;
  }
  return path.posix.basename(candidate) === ".gbrain-context-disabled";
};

const isDeniedBrowseMutationPath = (rawPath) =>
  isSecretBearingBrowsePath(rawPath) ||
  isProtectedConfigBrowsePath(rawPath) ||
  isProtectedSecretAncestorDir(rawPath) ||
  isProtectedExtensionBrowsePath(rawPath) ||
  isBobochangProtectedBrowsePath(rawPath);

// Symlink-safe: after the lexical check, canonicalize (realpath) and re-check
// containment on the canonical path. The returned absolutePath/relativePath
// are canonical — callers must operate on them (not the request path), so a
// symlink inside the root cannot smuggle an fs op outside it, and locked-path
// policy checks see the real target.
const resolveSafePath = (
  inputPath,
  kRootResolved,
  kRootWithSep,
  kRootDisplayName,
  { fsModule = fs } = {},
) => {
  const relativePath = normalizeRelativePath(inputPath);
  const absolutePath = path.resolve(kRootResolved, relativePath);
  const isInsideRoot =
    absolutePath === kRootResolved || absolutePath.startsWith(kRootWithSep);
  if (!isInsideRoot) {
    return { ok: false, error: `Path must stay within ${kRootDisplayName}` };
  }
  const contained = resolveContainedPath(absolutePath, kRootResolved, {
    fsModule,
  });
  if (!contained.ok) {
    return { ok: false, error: `Path must stay within ${kRootDisplayName}` };
  }
  return {
    ok: true,
    relativePath: toRelativePath(contained.absolutePath, contained.rootPath),
    absolutePath: contained.absolutePath,
  };
};

const toRelativePath = (absolutePath, kRootResolved) => {
  const relative = path.relative(kRootResolved, absolutePath);
  return relative === "" ? "" : relative.split(path.sep).join("/");
};

const matchesPolicyPath = (policyPathSet, normalizedPath) => {
  const safeNormalizedPath = String(normalizedPath || "").trim();
  if (!safeNormalizedPath) return false;
  for (const policyPath of policyPathSet) {
    if (
      safeNormalizedPath === policyPath ||
      safeNormalizedPath.endsWith(`/${policyPath}`) ||
      safeNormalizedPath.startsWith(`${policyPath}/`) ||
      safeNormalizedPath.includes(`/${policyPath}/`)
    ) {
      return true;
    }
  }
  return false;
};

// Ancestor-aware policy containment (fix wave F148). matchesPolicyPath only
// asks "is the target at or under a policy path?"; moving or deleting an
// ANCESTOR folder (skills, hooks/bootstrap, .alphaclaw) carried the locked or
// protected entries with it and bypassed every 403 (the .alphaclaw example
// self-revoked the agent-admin token). Two checks: lexical (a policy path
// starts with the target) and, for directories, an on-disk walk for any
// present entry that matches a policy path — bounded so a huge folder cannot
// stall the event loop (over the bound → treated as containing).
const kPolicyWalkEntryBudget = 20_000;

const containsPolicyPath = (policyPathSet, normalizedPath) => {
  const target = String(normalizedPath || "").trim();
  if (!target) return false;
  if (matchesPolicyPath(policyPathSet, target)) return true;
  for (const policyPath of policyPathSet) {
    if (policyPath === target || policyPath.startsWith(`${target}/`)) return true;
  }
  return false;
};

const directoryContainsPolicyPath = ({
  fsModule = fs,
  absoluteDir,
  rootResolved,
  policyPathSets,
}) => {
  const stack = [absoluteDir];
  let budget = kPolicyWalkEntryBudget;
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fsModule.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if ((budget -= 1) <= 0) return { contains: true, reason: "too_large_to_verify" };
      const absoluteEntry = path.join(dir, entry.name);
      const relative = normalizePolicyPath(toRelativePath(absoluteEntry, rootResolved));
      if (isUsageLedgerBrowsePath(relative) || isTraceStateBrowsePath(relative)) {
        return { contains: true, reason: "contains_policy_path", entry: relative };
      }
      for (const policyPathSet of policyPathSets) {
        if (matchesPolicyPath(policyPathSet, relative)) {
          return { contains: true, reason: "contains_policy_path", entry: relative };
        }
      }
      if (entry.isDirectory()) stack.push(absoluteEntry);
    }
  }
  return { contains: false };
};

module.exports = {
  normalizeRelativePath,
  normalizePolicyPath,
  normalizeBrowseCandidatePath,
  isUsageLedgerBrowsePath,
  isTraceStateBrowsePath,
  isSecretBearingBrowsePath,
  isProtectedConfigBrowsePath,
  isProtectedSecretAncestorDir,
  isProtectedBrowseRootDir,
  isProtectedSecretOrAncestorBrowsePath,
  isDeniedBrowseMutationPath,
  resolveSafePath,
  toRelativePath,
  matchesPolicyPath,
  containsPolicyPath,
  directoryContainsPolicyPath,
};
