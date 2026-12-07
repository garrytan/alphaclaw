const fs = require("fs");
const os = require("os");
const path = require("path");
const { readDeletionFacts } = require("../agents/delete-agent/read-back");
const {
  readOpenclawConfigForWrite,
  readOnDiskAgents,
  updateOpenclawConfig,
} = require("../openclaw-config");
const { resolveDefaultAgentId } = require("../openclaw-config-migrations");
const { writeFileAtomic } = require("../utils/safe-file");
const { resolveContainedPath } = require("../utils/safe-path");
const { isNonArrayObject } = require("../utils/object");
const {
  applyRelayGuardEntry,
  buildRelayGuardEntry,
  isManagedRelayGuardEntry,
  kRelayGuardPluginId,
} = require("../relay/guard-entry");
const {
  normalizeAgentId,
  isBobochangKidAgentId,
} = require("../../plugin/relay-guard/policy");
const {
  kBobochangKidAgentId,
  kBobochangKidDisplayName,
  kBobochangKidAllowedTools,
  kGbrainContextDisabledSentinel,
  kGbrainContextDisabledContent,
  kGbrainContextEnginePluginId,
  kBobochangForbiddenWorkspaceFiles,
  resolveBobochangKidPaths,
} = require("./constants");

const kAllowedStrictWorkspaceEntries = new Set([kGbrainContextDisabledSentinel]);
const kOpenclawStockTemplateFiles = new Set([
  "AGENTS.md",
  "SOUL.md",
  "IDENTITY.md",
  "USER.md",
  "BOOTSTRAP.md",
  "TOOLS.md",
]);
const kAlwaysForbiddenWorkspaceEntries = new Set([
  "MEMORY.md",
  "DREAMS.md",
  "memory",
  "hooks",
]);

let cachedOpenclawTemplates = null;

const findOpenclawPackageRoot = (startDir = __dirname) => {
  let current = path.resolve(startDir);
  while (true) {
    const candidate = path.join(current, "node_modules", "openclaw", "package.json");
    if (fs.existsSync(candidate)) return path.dirname(candidate);
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
};

// Mirrors OpenClaw's extractFrontmatterBlock(raw)?.body.replace(/^\s+/, '') ?? raw
// used by loadWorkspaceTemplate in dist/workspace-*.mjs.
const stripTemplateFrontmatter = (raw) => {
  const text = String(raw || "");
  if (!text.startsWith("---")) return text;
  const match = text.match(/^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/);
  if (!match) return text;
  return text.slice(match[0].length).replace(/^\s+/, "");
};

const loadOpenclawStockTemplates = () => {
  if (cachedOpenclawTemplates !== null) return cachedOpenclawTemplates;
  const templates = new Map();
  const root = findOpenclawPackageRoot(__dirname);
  if (!root) {
    cachedOpenclawTemplates = templates;
    return templates;
  }
  const tplDir = path.join(root, "docs", "reference", "templates");
  for (const filename of kOpenclawStockTemplateFiles) {
    const fullPath = path.join(tplDir, filename);
    try {
      const raw = fs.readFileSync(fullPath, "utf8");
      templates.set(filename, stripTemplateFrontmatter(raw));
    } catch {}
  }
  cachedOpenclawTemplates = templates;
  return templates;
};

const isSymlink = (fsModule, targetPath) => {
  try {
    return fsModule.lstatSync(targetPath).isSymbolicLink();
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
};

const listConfigAgents = (cfg) => {
  const agents = isNonArrayObject(cfg?.agents) ? cfg.agents : {};
  if (isNonArrayObject(agents.entries)) {
    return Object.entries(agents.entries)
      .map(([id, entry]) =>
        isNonArrayObject(entry) ? { id, ...entry } : { id },
      )
      .filter((entry) => String(entry.id || "").trim());
  }
  if (Array.isArray(agents.list)) {
    return agents.list
      .filter(isNonArrayObject)
      .map((entry) => ({ ...entry, id: String(entry.id || "").trim() }))
      .filter((entry) => entry.id);
  }
  return [];
};

const hasAgentRosterProperty = (cfg) => {
  const agents = isNonArrayObject(cfg?.agents) ? cfg.agents : null;
  if (!agents) return false;
  return (
    (Object.prototype.hasOwnProperty.call(agents, "entries") &&
      agents.entries !== undefined) ||
    (Object.prototype.hasOwnProperty.call(agents, "list") &&
      agents.list !== undefined)
  );
};

// Mirrors pinned OpenClaw 2026.12.3 tryResolveLegacyDataOwner
// (dist/agent-roster-*.mjs) verbatim.
const tryResolveLegacyDataOwner = (cfg) => {
  const agents = isNonArrayObject(cfg?.agents) ? cfg.agents : {};
  const list = listConfigAgents(cfg);
  if (agents.ownership !== "explicit") {
    const defaults = list.filter((entry) => entry.default === true);
    if (defaults.length === 1) {
      return normalizeAgentId(defaults[0].id);
    }
  }
  if (list.length === 0) {
    return hasAgentRosterProperty(cfg) ? null : "main";
  }
  if (list.length === 1) {
    return normalizeAgentId(list[0].id);
  }
  return null;
};

const hasBobochangKidAgent = (cfg) =>
  listConfigAgents(cfg).some((entry) => isBobochangKidAgentId(entry.id));

// Mirrors pinned OpenClaw 2026.12.3 resolveAgentWorkspaceDir +
// resolveEffectiveAgentDir (dist/agent-scope-config-*.mjs) verbatim so
// Matches lib/server/gateway.js gatewayEnv() where HOME and OPENCLAW_HOME are
// always pinned to the deployment rootDir rather than the invoking CLI shell's HOME.
const resolveGatewayHomeDir = ({ openclawDir, rootDir = null, env = process.env } = {}) => {
  if (typeof env?.OPENCLAW_HOME === "string" && env.OPENCLAW_HOME.trim()) {
    return path.resolve(env.OPENCLAW_HOME.trim());
  }
  if (rootDir) return path.resolve(String(rootDir));
  const baseDir = openclawDir ? path.resolve(String(openclawDir)) : "";
  if (baseDir) return path.dirname(baseDir);
  if (typeof env?.HOME === "string" && env.HOME.trim()) {
    return path.resolve(env.HOME.trim());
  }
  return os.homedir();
};

const hasIncludeDirective = (node, seen = new Set()) => {
  if (!node || typeof node !== "object") return false;
  if (seen.has(node)) return false;
  seen.add(node);
  if (Array.isArray(node)) {
    return node.some((item) => hasIncludeDirective(item, seen));
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === "$include") return true;
    if (hasIncludeDirective(value, seen)) return true;
  }
  return false;
};

const readRawOnDiskConfigHasInclude = ({ fsModule = fs, openclawDir }) => {
  const configPath = path.join(path.resolve(String(openclawDir || "")), "openclaw.json");
  if (!fsModule.existsSync(configPath)) return false;
  try {
    const raw = JSON.parse(fsModule.readFileSync(configPath, "utf8"));
    return hasIncludeDirective(raw);
  } catch {
    return false;
  }
};

// Canonicalizes targetPath even when the leaf (or several trailing segments)
// does not exist yet, by resolving the nearest existing ancestor via realpathSync.
const canonicalizeWithAncestor = (targetPath, fsModule = fs) => {
  const abs = path.resolve(String(targetPath || ""));
  const pending = [];
  let cursor = abs;
  while (true) {
    try {
      const real = fsModule.realpathSync(cursor);
      return pending.length ? path.join(real, ...pending.reverse()) : real;
    } catch (error) {
      if (error?.code !== "ENOENT") {
        throw new Error(
          "Cannot resolve canonical path for \"" + abs + "\": " + (error?.code || error?.message || error),
        );
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) return abs;
      pending.push(path.basename(cursor));
      cursor = parent;
    }
  }
};

const kUnresolvedEnvSubstPattern = /\$\{[A-Za-z_][A-Za-z0-9_]*\}/;

const expandConfiguredPath = (rawPath, { homeDir, baseDir = "" } = {}) => {
  const trimmed = String(rawPath || "").trim();
  if (!trimmed) return "";
  if (kUnresolvedEnvSubstPattern.test(trimmed)) {
    throw new Error(
      `Configured path "${trimmed}" contains an unresolved OpenClaw environment substitution; resolve it before provisioning bobochang-kid so existing agent paths cannot drift`,
    );
  }
  const resolvedHome = homeDir ? path.resolve(homeDir) : os.homedir();
  if (trimmed === "~") return resolvedHome;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.resolve(resolvedHome, trimmed.slice(2));
  }
  return baseDir ? path.resolve(baseDir, trimmed) : path.resolve(trimmed);
};

const resolveDefaultOwnerWorkspace = ({
  cfg,
  openclawDir,
  rootDir = null,
  env = process.env,
} = {}) => {
  const baseDir = path.resolve(String(openclawDir || ""));
  const homeDir = resolveGatewayHomeDir({ openclawDir: baseDir, rootDir, env });
  const agentsObj = isNonArrayObject(cfg?.agents) ? cfg.agents : {};
  const configuredDefaultWorkspace =
    typeof agentsObj.defaults?.workspace === "string" &&
    agentsObj.defaults.workspace.trim()
      ? expandConfiguredPath(agentsObj.defaults.workspace.trim(), {
          homeDir,
          baseDir,
        })
      : "";
  if (configuredDefaultWorkspace) return configuredDefaultWorkspace;
  const rawEnvWorkspace =
    typeof env?.OPENCLAW_WORKSPACE_DIR === "string"
      ? env.OPENCLAW_WORKSPACE_DIR.trim()
      : "";
  if (rawEnvWorkspace) {
    if (!path.isAbsolute(rawEnvWorkspace)) {
      throw new Error(
        `OPENCLAW_WORKSPACE_DIR ("${rawEnvWorkspace}") must be an absolute path when provisioning bobochang-kid so the owner workspace cannot depend on CLI cwd`,
      );
    }
    return path.resolve(rawEnvWorkspace);
  }
  return path.join(baseDir, "workspace");
};

// provisioning never drifts any existing agent's workspace or agentDir.
const resolveEffectiveAgentPaths = ({
  cfg,
  openclawDir,
  rootDir = null,
  env = process.env,
}) => {
  const baseDir = path.resolve(String(openclawDir || ""));
  const homeDir = resolveGatewayHomeDir({ openclawDir: baseDir, rootDir, env });
  const agentsObj = isNonArrayObject(cfg?.agents) ? cfg.agents : {};
  const list = listConfigAgents(cfg);
  const configuredDefaultWorkspace =
    typeof agentsObj.defaults?.workspace === "string" &&
    agentsObj.defaults.workspace.trim()
      ? expandConfiguredPath(agentsObj.defaults.workspace.trim(), {
          homeDir,
          baseDir,
        })
      : "";
  const defaultOwnerWorkspace = resolveDefaultOwnerWorkspace({
    cfg,
    openclawDir: baseDir,
    rootDir,
    env,
  });
  const legacyDataOwner = tryResolveLegacyDataOwner(cfg);
  const result = new Map();
  for (const entry of list) {
    const id = String(entry.id || "").trim();
    if (!id) continue;
    const normId = normalizeAgentId(id);
    const explicitWorkspace =
      typeof entry.workspace === "string" && entry.workspace.trim()
        ? expandConfiguredPath(entry.workspace.trim(), { homeDir, baseDir })
        : "";
    let effectiveWorkspace;
    if (explicitWorkspace) {
      effectiveWorkspace = explicitWorkspace;
    } else if (legacyDataOwner && normId === legacyDataOwner) {
      effectiveWorkspace = defaultOwnerWorkspace;
    } else if (configuredDefaultWorkspace) {
      effectiveWorkspace = path.join(configuredDefaultWorkspace, normId);
    } else {
      effectiveWorkspace = path.join(baseDir, `workspace-${normId}`);
    }
    const explicitAgentDir =
      typeof entry.agentDir === "string" && entry.agentDir.trim()
        ? expandConfiguredPath(entry.agentDir.trim(), { homeDir, baseDir })
        : "";
    const effectiveAgentDir = explicitAgentDir
      ? explicitAgentDir
      : path.join(baseDir, "agents", normId, "agent");
    result.set(id, {
      workspace: effectiveWorkspace,
      agentDir: effectiveAgentDir,
    });
  }
  return result;
};

const buildBobochangKidAgentEntry = ({ openclawDir }) => {
  const { workspacePath, agentDirPath } = resolveBobochangKidPaths({
    openclawDir,
  });
  return {
    id: kBobochangKidAgentId,
    name: kBobochangKidDisplayName,
    workspace: workspacePath,
    agentDir: agentDirPath,
    contextInjection: "never",
    skills: [],
    subagents: { allowAgents: [] },
    tools: {
      profile: "minimal",
      allow: [...kBobochangKidAllowedTools],
      deny: ["*"],
      elevated: { enabled: false },
      agentToAgent: { send: [] },
      codeMode: { enabled: false },
    },
  };
};

// Distinguishes an already-managed bobochang-kid isolation profile from an
// ordinary pre-existing agent that happened to share the same id, without
// adding non-schema properties to agents.entries["bobochang-kid"].
const isManagedBobochangKidEntry = (entry, expectedPaths) => {
  if (!isNonArrayObject(entry)) return false;
  if (entry.contextInjection !== "never") return false;
  const tools = isNonArrayObject(entry.tools) ? entry.tools : null;
  if (!tools) return false;
  if (!Array.isArray(tools.allow) || tools.allow.length !== 0) return false;
  if (!Array.isArray(tools.deny) || !tools.deny.includes("*")) return false;
  if (!String(entry.workspace || "").trim() || !String(entry.agentDir || "").trim()) {
    return false;
  }
  return (
    path.resolve(entry.workspace) === path.resolve(expectedPaths.workspacePath) &&
    path.resolve(entry.agentDir) === path.resolve(expectedPaths.agentDirPath)
  );
};

const hasKidTelegramTopics = (groups) => {
  if (!isNonArrayObject(groups)) return false;
  for (const groupCfg of Object.values(groups)) {
    const topics = isNonArrayObject(groupCfg?.topics) ? groupCfg.topics : null;
    if (!topics) continue;
    for (const topicCfg of Object.values(topics)) {
      if (isBobochangKidAgentId(topicCfg?.agentId)) return true;
    }
  }
  return false;
};

const hasKidChannelBindings = (cfg) => {
  if (
    Array.isArray(cfg?.bindings) &&
    cfg.bindings.some((binding) => isBobochangKidAgentId(binding?.agentId))
  ) {
    return true;
  }
  const telegram = isNonArrayObject(cfg?.channels?.telegram)
    ? cfg.channels.telegram
    : null;
  if (telegram) {
    if (hasKidTelegramTopics(telegram.groups)) return true;
    if (isNonArrayObject(telegram.accounts)) {
      for (const accountCfg of Object.values(telegram.accounts)) {
        if (hasKidTelegramTopics(accountCfg?.groups)) return true;
      }
    }
  }
  return false;
};

const pathsOverlap = (a, b) => {
  const left = path.resolve(String(a || ""));
  const right = path.resolve(String(b || ""));
  if (left === right) return true;
  const relAB = path.relative(left, right);
  if (relAB && !relAB.startsWith("..") && !path.isAbsolute(relAB)) return true;
  const relBA = path.relative(right, left);
  if (relBA && !relBA.startsWith("..") && !path.isAbsolute(relBA)) return true;
  return false;
};

const assertSafePathSegments = ({ fsModule, rootPath, targetPath }) => {
  const canonicalRoot = fsModule.realpathSync(path.resolve(rootPath));
  const rel = path.relative(path.resolve(rootPath), path.resolve(targetPath));
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Path escapes OpenClaw state directory: ${targetPath}`);
  }
  let current = canonicalRoot;
  for (const segment of rel.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    if (isSymlink(fsModule, current)) {
      throw new Error(`Refusing symlinked path segment for bobochang-kid: ${current}`);
    }
  }
  const contained = resolveContainedPath(
    path.join(canonicalRoot, rel),
    canonicalRoot,
    { fsModule },
  );
  if (!contained.ok) {
    throw new Error(`Path is not contained within OpenClaw state directory: ${targetPath}`);
  }
  return contained.absolutePath;
};

const ensurePrivateDir = ({ fsModule, rootPath, targetPath }) => {
  const safePath = assertSafePathSegments({ fsModule, rootPath, targetPath });
  if (fsModule.existsSync(safePath)) {
    const stat = fsModule.lstatSync(safePath);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`Expected non-symlink directory for bobochang-kid: ${safePath}`);
    }
  } else {
    fsModule.mkdirSync(safePath, { recursive: true, mode: 0o700 });
  }
  fsModule.chmodSync(safePath, 0o700);
  return fsModule.realpathSync(safePath);
};

const assertOpenclawRuntimeStateDirClean = ({ fsModule, stateDirPath }) => {
  const children = fsModule.readdirSync(stateDirPath, { withFileTypes: true });
  for (const child of children) {
    const childPath = path.join(stateDirPath, child.name);
    const childStat = fsModule.lstatSync(childPath);
    if (childStat.isSymbolicLink() || !childStat.isFile()) {
      throw new Error(
        `bobochang-kid .openclaw state directory contains non-file entry: ${child.name}`,
      );
    }
    if (!child.name.endsWith(".json")) {
      throw new Error(
        `bobochang-kid .openclaw state directory contains unexpected file: ${child.name}`,
      );
    }
  }
};

// OpenClaw 2026.12+ runs git init in freshly prepared workspaces on the first
// turn. Allow a clean local .git directory (no symlinks, no configured remote)
// while still rejecting cloned owner repositories.
const assertOpenclawLocalGitDirClean = ({ fsModule, gitDirPath }) => {
  const children = fsModule.readdirSync(gitDirPath, { withFileTypes: true });
  for (const child of children) {
    const childPath = path.join(gitDirPath, child.name);
    const childStat = fsModule.lstatSync(childPath);
    if (childStat.isSymbolicLink()) {
      throw new Error(
        `bobochang-kid .git directory must not contain symlinks: ${child.name}`,
      );
    }
  }
  const gitConfigPath = path.join(gitDirPath, "config");
  if (fsModule.existsSync(gitConfigPath)) {
    const cfgStat = fsModule.lstatSync(gitConfigPath);
    if (cfgStat.isSymbolicLink() || !cfgStat.isFile()) {
      throw new Error("bobochang-kid .git/config must be a regular file");
    }
    const gitCfg = fsModule.readFileSync(gitConfigPath, "utf8");
    if (/\[\s*remote\s+"/i.test(gitCfg)) {
      throw new Error(
        "bobochang-kid .git directory must not have configured git remotes",
      );
    }
  }
};

const assertWorkspaceClean = ({
  fsModule,
  workspacePath,
  allowRuntimeTemplates = false,
}) => {
  const entries = fsModule.readdirSync(workspacePath, { withFileTypes: true });
  const stockTemplates = allowRuntimeTemplates ? loadOpenclawStockTemplates() : null;
  for (const entry of entries) {
    const entryPath = path.join(workspacePath, entry.name);
    const stat = fsModule.lstatSync(entryPath);
    if (stat.isSymbolicLink()) {
      throw new Error(`bobochang-kid workspace must not contain symlinks: ${entry.name}`);
    }
    if (kAlwaysForbiddenWorkspaceEntries.has(entry.name)) {
      throw new Error(
        `bobochang-kid workspace must not contain owner bootstrap or memory path: ${entry.name}`,
      );
    }
    if (kAllowedStrictWorkspaceEntries.has(entry.name)) {
      if (!stat.isFile()) {
        throw new Error(`Expected regular file at ${entryPath}`);
      }
      continue;
    }
    if (allowRuntimeTemplates) {
      if (entry.name === ".openclaw" && stat.isDirectory()) {
        assertOpenclawRuntimeStateDirClean({ fsModule, stateDirPath: entryPath });
        continue;
      }
      if (entry.name === ".git" && stat.isDirectory()) {
        assertOpenclawLocalGitDirClean({ fsModule, gitDirPath: entryPath });
        continue;
      }
      if (entry.name === "openclaw-workspace-state.json" && stat.isFile()) {
        continue;
      }
      if (kOpenclawStockTemplateFiles.has(entry.name) && stat.isFile()) {
        const actualContent = fsModule.readFileSync(entryPath, "utf8");
        const expectedTemplate = stockTemplates?.get(entry.name);
        if (typeof expectedTemplate === "string" && actualContent === expectedTemplate) {
          continue;
        }
        throw new Error(
          `bobochang-kid workspace contains customized or version-mismatched bootstrap file: ${entry.name} (remove unmodified template or re-run OpenClaw setup if OpenClaw was upgraded)`,
        );
      }
    }
    if (kBobochangForbiddenWorkspaceFiles.includes(entry.name)) {
      throw new Error(
        `bobochang-kid workspace must not contain owner bootstrap file: ${entry.name}`,
      );
    }
    throw new Error(
      `bobochang-kid workspace contains unexpected entry "${entry.name}"; refusing to reuse dirty directory`,
    );
  }
};

const assertDisjointFromExistingAgents = ({
  expectedPaths,
  existingAgentPaths,
  fsModule,
  homeDir = null,
}) => {
  if (isSymlink(fsModule, expectedPaths.workspacePath)) {
    throw new Error(`Refusing symlinked workspace path for bobochang-kid: ${expectedPaths.workspacePath}`);
  }
  if (isSymlink(fsModule, expectedPaths.agentDirPath)) {
    throw new Error(`Refusing symlinked agentDir path for bobochang-kid: ${expectedPaths.agentDirPath}`);
  }
  const resolvedKidWs = canonicalizeWithAncestor(
    expectedPaths.workspacePath,
    fsModule,
  );
  const resolvedKidAgentDir = canonicalizeWithAncestor(
    expectedPaths.agentDirPath,
    fsModule,
  );

  for (const [otherId, otherPaths] of existingAgentPaths.entries()) {
    if (isBobochangKidAgentId(otherId)) continue;
    for (const candidate of [otherPaths.workspace, otherPaths.agentDir]) {
      if (!candidate) continue;
      const expanded = expandConfiguredPath(candidate, { homeDir });
      const resolvedOther = canonicalizeWithAncestor(expanded, fsModule);
      if (
        pathsOverlap(resolvedOther, resolvedKidWs) ||
        pathsOverlap(resolvedOther, resolvedKidAgentDir)
      ) {
        throw new Error(
          `bobochang-kid paths must stay disjoint from agent "${otherId}"`,
        );
      }
    }
  }
};

const ensureCleanBobochangWorkspace = ({
  openclawDir,
  fsModule = fs,
  existingAgentPaths = new Map(),
  allowRuntimeTemplates = false,
  homeDir = null,
}) => {
  const baseDir = path.resolve(String(openclawDir || ""));
  if (!fsModule.existsSync(baseDir)) {
    fsModule.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
  }
  const paths = resolveBobochangKidPaths({ openclawDir: baseDir });
  assertDisjointFromExistingAgents({
    expectedPaths: paths,
    existingAgentPaths,
    fsModule,
    homeDir,
  });
  const realWorkspace = ensurePrivateDir({
    fsModule,
    rootPath: baseDir,
    targetPath: paths.workspacePath,
  });
  const realAgentDir = ensurePrivateDir({
    fsModule,
    rootPath: baseDir,
    targetPath: paths.agentDirPath,
  });
  assertDisjointFromExistingAgents({
    expectedPaths: { workspacePath: realWorkspace, agentDirPath: realAgentDir },
    existingAgentPaths,
    fsModule,
    homeDir,
  });
  assertWorkspaceClean({
    fsModule,
    workspacePath: realWorkspace,
    allowRuntimeTemplates,
  });
  const sentinelPath = path.join(realWorkspace, kGbrainContextDisabledSentinel);
  if (isSymlink(fsModule, sentinelPath)) {
    throw new Error(`Refusing symlinked sentinel file: ${sentinelPath}`);
  }
  writeFileAtomic(sentinelPath, kGbrainContextDisabledContent, {
    fsModule,
    mode: 0o600,
  });
  return {
    workspacePath: paths.workspacePath,
    agentDirPath: paths.agentDirPath,
    sentinelPath: paths.sentinelPath,
  };
};

const hasGbrainContextEngineConfigured = (cfg) => {
  const plugins = isNonArrayObject(cfg?.plugins) ? cfg.plugins : {};
  if (isNonArrayObject(plugins.entries?.[kGbrainContextEnginePluginId])) {
    return true;
  }
  if (plugins.slots?.contextEngine === kGbrainContextEnginePluginId) {
    return true;
  }
  if (
    Array.isArray(plugins.allow) &&
    plugins.allow.includes(kGbrainContextEnginePluginId)
  ) {
    return true;
  }
  return false;
};

const ensureGbrainContextEngineExcluded = (cfg) => {
  if (!isNonArrayObject(cfg.plugins)) cfg.plugins = {};
  if (!isNonArrayObject(cfg.plugins.entries)) cfg.plugins.entries = {};
  const existing = isNonArrayObject(
    cfg.plugins.entries[kGbrainContextEnginePluginId],
  )
    ? cfg.plugins.entries[kGbrainContextEnginePluginId]
    : {};
  const existingConfig = isNonArrayObject(existing.config)
    ? existing.config
    : {};
  const currentExcluded = Array.isArray(existingConfig.excludedAgentIds)
    ? existingConfig.excludedAgentIds
        .map((id) => String(id || "").trim())
        .filter(Boolean)
    : [];
  const nextExcluded = currentExcluded.includes(kBobochangKidAgentId)
    ? currentExcluded
    : [...currentExcluded, kBobochangKidAgentId];
  cfg.plugins.entries[kGbrainContextEnginePluginId] = {
    ...existing,
    config: {
      ...existingConfig,
      excludedAgentIds: nextExcluded,
    },
  };
};

const provisionBobochangKidProfile = ({
  openclawDir,
  rootDir = null,
  configureGbrainContextEngine = false,
  fsModule = fs,
  env = process.env,
  log = () => {},
} = {}) => {
  if (!openclawDir || typeof openclawDir !== "string") {
    throw new Error("openclawDir is required");
  }
  const baseDir = path.resolve(openclawDir);
  const effectiveRootDir = rootDir || path.dirname(baseDir);
  const homeDir = resolveGatewayHomeDir({
    openclawDir: baseDir,
    rootDir: effectiveRootDir,
    env,
  });
  const expectedPaths = resolveBobochangKidPaths({ openclawDir: baseDir });
  let seededPaths = null;
  let gbrainContextEngineUpdated = false;
  let relayGuardConfigured = false;
  let restartRequired = false;
  let ownerAgentId = "main";

  const writeResult = updateOpenclawConfig({
    fsModule,
    openclawDir: baseDir,
    mutate: (cfg) => {
      const onDiskRoster = readOnDiskAgents({ fsModule, openclawDir: baseDir });
      if (onDiskRoster.legacy) {
        throw new Error(
          'openclaw.json still uses a legacy agents.list or boolean default marker; run "openclaw doctor --fix" before provisioning bobochang-kid',
        );
      }
      if (
        readRawOnDiskConfigHasInclude({ fsModule, openclawDir: baseDir }) ||
        hasIncludeDirective(cfg)
      ) {
        throw new Error(
          'openclaw.json uses "$include" directives; resolve or inline them before provisioning bobochang-kid so existing agent workspaces and isolation rules cannot be bypassed or drifted',
        );
      }
      if (!isNonArrayObject(cfg.agents)) cfg.agents = {};
      const existingList = listConfigAgents(cfg);

      for (const entry of existingList) {
        if (
          entry.id !== kBobochangKidAgentId &&
          normalizeAgentId(entry.id) === kBobochangKidAgentId
        ) {
          throw new Error(
            `Existing agent id "${entry.id}" normalizes to "${kBobochangKidAgentId}"; refusing to provision`,
          );
        }
      }

      if (hasKidChannelBindings(cfg)) {
        throw new Error(
          'Existing channel bindings target "bobochang-kid"; remove them before provisioning the isolation profile',
        );
      }

      const existingKid =
        existingList.find((entry) => entry.id === kBobochangKidAgentId) || null;
      const nonKidExisting = existingList.filter(
        (entry) => entry.id !== kBobochangKidAgentId,
      );
      if (existingKid) {
        if (
          nonKidExisting.length === 0 ||
          !isManagedBobochangKidEntry(existingKid, expectedPaths)
        ) {
          throw new Error(
            'Refusing to overwrite existing unmanaged agent "bobochang-kid"; remove or migrate it explicitly first',
          );
        }
      } else {
        const deletionFacts = readDeletionFacts({
          openclawDir: baseDir,
          agentId: kBobochangKidAgentId,
          fsModule,
        });
        if (!deletionFacts.stateReadable) {
          throw new Error(
            'Cannot read OpenClaw state database to verify deletion journal for "bobochang-kid"; refusing to provision',
          );
        }
        if (deletionFacts.journal) {
          throw new Error(
            `Agent "${kBobochangKidAgentId}" has an OpenClaw deletion journal record (operation ${deletionFacts.journal.operationId || "unknown"}); reclaim or clear it via OpenClaw before re-provisioning`,
          );
        }
        if (
          Array.isArray(deletionFacts.registered) &&
          deletionFacts.registered.length > 0
        ) {
          throw new Error(
            `Agent "${kBobochangKidAgentId}" still has registered OpenClaw databases (${deletionFacts.registered.length}); purge prior agent state before provisioning a fresh kid profile`,
          );
        }
        const kidSessionsDir = path.join(
          path.dirname(expectedPaths.agentDirPath),
          "sessions",
        );
        for (const priorDir of [expectedPaths.agentDirPath, kidSessionsDir]) {
          if (fsModule.existsSync(priorDir)) {
            if (isSymlink(fsModule, priorDir)) {
              throw new Error(`Refusing symlinked prior agent state path: ${priorDir}`);
            }
            const stat = fsModule.lstatSync(priorDir);
            if (!stat.isDirectory()) {
              throw new Error(`Prior bobochang-kid path is not a directory: ${priorDir}`);
            }
            if (fsModule.readdirSync(priorDir).length > 0) {
              throw new Error(
                `Prior state exists in ${priorDir}; refusing to adopt existing agent history as a fresh bobochang-kid profile`,
              );
            }
          }
        }
      }

      const beforePaths = resolveEffectiveAgentPaths({
        cfg,
        openclawDir: baseDir,
        rootDir: effectiveRootDir,
        env,
      });
      assertDisjointFromExistingAgents({
        expectedPaths,
        existingAgentPaths: beforePaths,
        fsModule,
        homeDir,
      });

      let nextList;
      if (nonKidExisting.length === 0) {
        ownerAgentId = "main";
        const defaultWorkspace = resolveDefaultOwnerWorkspace({
          cfg,
          openclawDir: baseDir,
          rootDir: effectiveRootDir,
          env,
        });
        nextList = [
          {
            id: "main",
            name: "Main Agent",
            default: true,
            workspace: defaultWorkspace,
            agentDir: path.join(baseDir, "agents", "main", "agent"),
          },
        ];
      } else {
        const preDefault = resolveDefaultAgentId({
          agents: { ...cfg.agents, list: nonKidExisting },
        });
        ownerAgentId =
          preDefault && !isBobochangKidAgentId(preDefault)
            ? preDefault
            : nonKidExisting[0].id;
        nextList = nonKidExisting.map((entry) => {
          const pinned = beforePaths.get(entry.id);
          const hasExplicitWs =
            typeof entry.workspace === "string" && entry.workspace.trim().length > 0;
          const hasExplicitAgentDir =
            typeof entry.agentDir === "string" && entry.agentDir.trim().length > 0;
          return {
            ...entry,
            ...(hasExplicitWs
              ? { workspace: entry.workspace }
              : pinned?.workspace
                ? { workspace: pinned.workspace }
                : {}),
            ...(hasExplicitAgentDir
              ? { agentDir: entry.agentDir }
              : pinned?.agentDir
                ? { agentDir: pinned.agentDir }
                : {}),
            default: entry.id === ownerAgentId,
          };
        });
      }

      const kidEntry = {
        ...buildBobochangKidAgentEntry({ openclawDir: baseDir }),
        default: false,
      };
      nextList.push(kidEntry);

      // Leave ownership unset when promoting from <=1 agent so
      // canonicalizeAgentsForWrite runs its full explicit-fleet backfill
      // (systemAgent, sessionStore, authInheritance, talk, channel bindings).
      if (cfg.agents.ownership === "explicit") {
        if (!isNonArrayObject(cfg.agents.defaults)) cfg.agents.defaults = {};
        const recordedSystem = String(
          cfg.agents.defaults.systemAgent?.agentId || "",
        ).trim();
        if (!recordedSystem || isBobochangKidAgentId(recordedSystem)) {
          cfg.agents.defaults.systemAgent = {
            ...(isNonArrayObject(cfg.agents.defaults.systemAgent)
              ? cfg.agents.defaults.systemAgent
              : {}),
            agentId: ownerAgentId,
          };
        }
      }
      cfg.agents.list = nextList;

      const afterPathsExplicit = resolveEffectiveAgentPaths({
        cfg: {
          ...cfg,
          agents: { ...cfg.agents, ownership: "explicit", list: nextList },
        },
        openclawDir: baseDir,
        rootDir: effectiveRootDir,
        env,
      });
      const afterPathsCurrent = resolveEffectiveAgentPaths({
        cfg,
        openclawDir: baseDir,
        rootDir: effectiveRootDir,
        env,
      });
      assertDisjointFromExistingAgents({
        expectedPaths,
        existingAgentPaths: afterPathsExplicit,
        fsModule,
        homeDir,
      });
      for (const [id, prior] of beforePaths.entries()) {
        if (isBobochangKidAgentId(id)) continue;
        for (const afterMap of [afterPathsExplicit, afterPathsCurrent]) {
          const after = afterMap.get(id);
          if (
            !after ||
            path.resolve(after.workspace) !== path.resolve(prior.workspace) ||
            path.resolve(after.agentDir) !== path.resolve(prior.agentDir)
          ) {
            throw new Error(
              `Provisioning bobochang-kid would move existing agent "${id}" workspace or agentDir; aborting`,
            );
          }
        }
      }

      const existingGuard = cfg.plugins?.entries?.[kRelayGuardPluginId];
      const existingDelegateAgents = Array.isArray(
        existingGuard?.config?.delegateAgents,
      )
        ? existingGuard.config.delegateAgents
        : [];
      const existingDelegateTools = Array.isArray(
        existingGuard?.config?.delegateTools,
      )
        ? existingGuard.config.delegateTools
        : [];
      const guardResult = applyRelayGuardEntry(
        cfg,
        buildRelayGuardEntry({
          rootDir: existingGuard?.config?.rootDir || effectiveRootDir,
          delegateAgents: existingDelegateAgents,
          delegateTools: existingDelegateTools,
        }),
        { log },
      );
      if (guardResult.conflict) {
        throw new Error(
          'plugins.entries["relay-guard"] is managed externally; refusing to provision bobochang-kid without AlphaClaw relay-guard ownership',
        );
      }
      if (!isManagedRelayGuardEntry(cfg)) {
        throw new Error(
          'AlphaClaw relay-guard cannot activate under the current plugins configuration (check plugins.enabled, plugins.deny, and plugins.allow); refusing to provision bobochang-kid',
        );
      }
      relayGuardConfigured = true;
      restartRequired = Boolean(guardResult.changed);

      if (
        configureGbrainContextEngine ||
        hasGbrainContextEngineConfigured(cfg)
      ) {
        ensureGbrainContextEngineExcluded(cfg);
        gbrainContextEngineUpdated = true;
      }

      // Only create workspace directories and sentinel after all config checks succeed.
      const sentinelAlreadyPresent =
        Boolean(existingKid) &&
        fsModule.existsSync(expectedPaths.sentinelPath) &&
        !isSymlink(fsModule, expectedPaths.sentinelPath);
      seededPaths = ensureCleanBobochangWorkspace({
        openclawDir: baseDir,
        fsModule,
        existingAgentPaths: beforePaths,
        allowRuntimeTemplates: sentinelAlreadyPresent,
        homeDir,
      });
    },
  });

  return {
    ok: true,
    agentId: kBobochangKidAgentId,
    ownerAgentId,
    configPath: writeResult.configPath,
    workspacePath: seededPaths.workspacePath,
    agentDirPath: seededPaths.agentDirPath,
    sentinelPath: seededPaths.sentinelPath,
    allowedTools: [...kBobochangKidAllowedTools],
    gbrainContextEngineUpdated,
    relayGuardConfigured,
    relayGuardConflict: false,
    restartRequired,
  };
};

const inspectBobochangKidProfile = ({
  openclawDir,
  rootDir = null,
  env = process.env,
  fsModule = fs,
} = {}) => {
  const baseDir = path.resolve(String(openclawDir || ""));
  const expected = resolveBobochangKidPaths({ openclawDir: baseDir });
  const errors = [];
  const checks = {};

  let cfg;
  try {
    cfg = readOpenclawConfigForWrite({ fsModule, openclawDir: baseDir });
  } catch (error) {
    return {
      ok: false,
      agentId: kBobochangKidAgentId,
      checks: { configReadable: false },
      errors: [`openclaw.json unreadable: ${error?.message || error}`],
    };
  }
  checks.configReadable = true;

  checks.noIncludeDirectives =
    !readRawOnDiskConfigHasInclude({ fsModule, openclawDir: baseDir }) &&
    !hasIncludeDirective(cfg);
  if (!checks.noIncludeDirectives) {
    errors.push(
      'openclaw.json contains unresolved "$include" directives that cannot be verified statically for bobochang-kid isolation',
    );
  }

  const agents = listConfigAgents(cfg);
  const kid = agents.find((entry) => entry.id === kBobochangKidAgentId) || null;
  checks.profileConfigured = Boolean(kid);
  if (!kid) errors.push("bobochang-kid agent entry is missing from openclaw.json");

  const collisions = agents.filter(
    (entry) =>
      entry.id !== kBobochangKidAgentId &&
      normalizeAgentId(entry.id) === kBobochangKidAgentId,
  );
  checks.noIdCollision = collisions.length === 0;
  if (!checks.noIdCollision) {
    errors.push(
      `Conflicting agent id normalizes to bobochang-kid: ${collisions.map((c) => c.id).join(", ")}`,
    );
  }

  checks.noChannelBindings = !hasKidChannelBindings(cfg);
  if (!checks.noChannelBindings) {
    errors.push("bobochang-kid must not have external channel bindings");
  }

  checks.explicitOwnership = cfg.agents?.ownership === "explicit";
  if (!checks.explicitOwnership) {
    errors.push('agents.ownership must be "explicit"');
  }

  const systemAgentId = String(
    cfg.agents?.defaults?.systemAgent?.agentId || "",
  ).trim();
  checks.notSystemAgent =
    Boolean(systemAgentId) && !isBobochangKidAgentId(systemAgentId);
  if (!checks.notSystemAgent) {
    errors.push("agents.defaults.systemAgent.agentId must name a non-kid owner agent");
  }

  const tools = isNonArrayObject(kid?.tools) ? kid.tools : {};
  const denyList = Array.isArray(tools.deny) ? tools.deny : [];
  const allowList = Array.isArray(tools.allow) ? tools.allow : null;
  checks.zeroToolsConfig =
    Array.isArray(allowList) &&
    allowList.length === 0 &&
    denyList.includes("*") &&
    tools.alsoAllow === undefined &&
    tools.elevated?.enabled === false &&
    tools.codeMode?.enabled === false &&
    Array.isArray(tools.agentToAgent?.send) &&
    tools.agentToAgent.send.length === 0;
  if (!checks.zeroToolsConfig) {
    errors.push(
      'bobochang-kid tools must set allow: [], deny: ["*"], elevated.enabled: false, codeMode.enabled: false, agentToAgent.send: []',
    );
  }

  checks.noSkills = Array.isArray(kid?.skills) && kid.skills.length === 0;
  if (!checks.noSkills) errors.push("bobochang-kid skills must be []");

  checks.noSubagents =
    Array.isArray(kid?.subagents?.allowAgents) &&
    kid.subagents.allowAgents.length === 0;
  if (!checks.noSubagents) {
    errors.push("bobochang-kid subagents.allowAgents must be []");
  }

  checks.contextInjectionNever = kid?.contextInjection === "never";
  if (!checks.contextInjectionNever) {
    errors.push('bobochang-kid contextInjection must be "never"');
  }

  checks.relayGuardEnabled = isManagedRelayGuardEntry(cfg);
  if (!checks.relayGuardEnabled) {
    errors.push("AlphaClaw-managed plugins.entries.relay-guard must be enabled and allowlisted");
  }

  if (hasGbrainContextEngineConfigured(cfg)) {
    const excluded =
      cfg.plugins?.entries?.[kGbrainContextEnginePluginId]?.config
        ?.excludedAgentIds;
    checks.gbrainContextEngineOptOut =
      Array.isArray(excluded) && excluded.includes(kBobochangKidAgentId);
    if (!checks.gbrainContextEngineOptOut) {
      errors.push(
        'plugins.entries["gbrain-context-engine"].config.excludedAgentIds must include "bobochang-kid"',
      );
    }
  } else {
    checks.gbrainContextEngineOptOut = true;
  }

  const deletionFacts = readDeletionFacts({
    openclawDir: baseDir,
    agentId: kBobochangKidAgentId,
    fsModule,
  });
  checks.noDeletionJournal = Boolean(deletionFacts.stateReadable && !deletionFacts.journal);
  if (!checks.noDeletionJournal) {
    errors.push(
      deletionFacts.journal
        ? `bobochang-kid has an OpenClaw deletion journal record (operation ${deletionFacts.journal.operationId || "unknown"})`
        : "Cannot read OpenClaw state database to verify deletion journal for bobochang-kid",
    );
  }

  const effectiveRootDir = rootDir || path.dirname(baseDir);
  const homeDir = resolveGatewayHomeDir({
    openclawDir: baseDir,
    rootDir: effectiveRootDir,
    env,
  });
  const effectivePaths = resolveEffectiveAgentPaths({
    cfg,
    openclawDir: baseDir,
    rootDir: effectiveRootDir,
    env,
  });
  const kidEffective = effectivePaths.get(kBobochangKidAgentId) || null;
  const workspacePath = String(kidEffective?.workspace || "");
  const agentDirPath = String(kidEffective?.agentDir || "");
  const canonicalPathsMatch =
    Boolean(kid) &&
    Boolean(workspacePath) &&
    Boolean(agentDirPath) &&
    path.resolve(workspacePath) === path.resolve(expected.workspacePath) &&
    path.resolve(agentDirPath) === path.resolve(expected.agentDirPath);
  checks.canonicalPaths = canonicalPathsMatch;
  if (!canonicalPathsMatch) {
    errors.push(
      `bobochang-kid workspace and agentDir must match canonical reserved paths (${expected.workspacePath} and ${expected.agentDirPath})`,
    );
  }

  let pathsDisjoint = false;
  if (canonicalPathsMatch) {
    try {
      assertDisjointFromExistingAgents({
        expectedPaths: { workspacePath, agentDirPath },
        existingAgentPaths: effectivePaths,
        fsModule,
        homeDir,
      });
      pathsDisjoint = true;
    } catch (error) {
      errors.push(String(error?.message || error));
    }
  }
  checks.pathsDisjoint = pathsDisjoint;

  let workspaceValid = false;
  let sentinelValid = false;
  if (canonicalPathsMatch) {
    try {
      const safeWs = assertSafePathSegments({
        fsModule,
        rootPath: baseDir,
        targetPath: workspacePath,
      });
      const safeAgentDir = assertSafePathSegments({
        fsModule,
        rootPath: baseDir,
        targetPath: agentDirPath,
      });
      const agentDirStat = fsModule.lstatSync(safeAgentDir);
      if (agentDirStat.isSymbolicLink() || !agentDirStat.isDirectory()) {
        throw new Error(`Expected non-symlink directory for bobochang-kid agentDir: ${safeAgentDir}`);
      }
      const wsStat = fsModule.lstatSync(safeWs);
      if (!wsStat.isSymbolicLink() && wsStat.isDirectory()) {
        const sentinelPath = path.join(safeWs, kGbrainContextDisabledSentinel);
        const sentinelStat = fsModule.lstatSync(sentinelPath);
        sentinelValid = !sentinelStat.isSymbolicLink() && sentinelStat.isFile();
        assertWorkspaceClean({
          fsModule,
          workspacePath: safeWs,
          allowRuntimeTemplates: sentinelValid,
        });
        workspaceValid = true;
      }
    } catch (error) {
      errors.push(String(error?.message || error));
    }
  }
  checks.workspaceClean = workspaceValid;
  checks.sentinelPresent = sentinelValid;
  if (!sentinelValid) {
    errors.push(
      `${kGbrainContextDisabledSentinel} sentinel missing or invalid in bobochang-kid workspace`,
    );
  }

  return {
    ok: errors.length === 0,
    agentId: kBobochangKidAgentId,
    workspacePath: workspacePath || expected.workspacePath,
    agentDirPath: agentDirPath || expected.agentDirPath,
    sentinelPath: path.join(
      workspacePath || expected.workspacePath,
      kGbrainContextDisabledSentinel,
    ),
    allowedTools: [...kBobochangKidAllowedTools],
    checks,
    errors,
  };
};

const reconcileBobochangGbrainOptOut = (cfg) => {
  const agents = listConfigAgents(cfg);
  const hasKid = agents.some((entry) => isBobochangKidAgentId(entry?.id));
  if (!hasKid || !hasGbrainContextEngineConfigured(cfg)) {
    return { changed: false };
  }
  const before = JSON.stringify(
    cfg?.plugins?.entries?.[kGbrainContextEnginePluginId]?.config
      ?.excludedAgentIds ?? null,
  );
  ensureGbrainContextEngineExcluded(cfg);
  const after = JSON.stringify(
    cfg?.plugins?.entries?.[kGbrainContextEnginePluginId]?.config
      ?.excludedAgentIds ?? null,
  );
  return { changed: before !== after };
};

module.exports = {
  findOpenclawPackageRoot,
  loadOpenclawStockTemplates,
  buildBobochangKidAgentEntry,
  isManagedBobochangKidEntry,
  resolveEffectiveAgentPaths,
  hasBobochangKidAgent,
  ensureCleanBobochangWorkspace,
  hasGbrainContextEngineConfigured,
  reconcileBobochangGbrainOptOut,
  provisionBobochangKidProfile,
  inspectBobochangKidProfile,
};
