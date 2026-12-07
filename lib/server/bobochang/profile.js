const fs = require("fs");
const path = require("path");
const {
  readOpenclawConfigForWrite,
  updateOpenclawConfig,
} = require("../openclaw-config");
const { resolveDefaultAgentId } = require("../openclaw-config-migrations");
const { writeFileAtomic } = require("../utils/safe-file");
const { resolveContainedPath } = require("../utils/safe-path");
const { isNonArrayObject } = require("../utils/object");
const {
  applyRelayGuardEntry,
  buildRelayGuardEntry,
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

const kAllowedWorkspaceEntries = new Set([kGbrainContextDisabledSentinel]);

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
  if (Array.isArray(agents.list)) {
    return agents.list
      .filter(isNonArrayObject)
      .map((entry) => ({ ...entry, id: String(entry.id || "").trim() }))
      .filter((entry) => entry.id);
  }
  if (isNonArrayObject(agents.entries)) {
    return Object.entries(agents.entries)
      .map(([id, entry]) =>
        isNonArrayObject(entry) ? { id, ...entry } : { id },
      )
      .filter((entry) => String(entry.id || "").trim());
  }
  return [];
};

const hasBobochangKidAgent = (cfg) =>
  listConfigAgents(cfg).some((entry) => isBobochangKidAgentId(entry.id));

const resolveEffectiveAgentPaths = ({ cfg, openclawDir }) => {
  const baseDir = path.resolve(String(openclawDir || ""));
  const agentsObj = isNonArrayObject(cfg?.agents) ? cfg.agents : {};
  const list = listConfigAgents(cfg);
  const defaultWorkspace =
    typeof agentsObj.defaults?.workspace === "string" &&
    agentsObj.defaults.workspace.trim()
      ? agentsObj.defaults.workspace.trim()
      : path.join(baseDir, "workspace");
  const isMultiAgent = list.length > 1 || agentsObj.ownership === "explicit";
  const result = new Map();
  for (const entry of list) {
    const id = String(entry.id || "").trim();
    if (!id) continue;
    const explicitWorkspace =
      typeof entry.workspace === "string" && entry.workspace.trim()
        ? entry.workspace.trim()
        : "";
    const effectiveWorkspace = explicitWorkspace
      ? explicitWorkspace
      : isMultiAgent
        ? path.join(defaultWorkspace, id)
        : defaultWorkspace;
    const explicitAgentDir =
      typeof entry.agentDir === "string" && entry.agentDir.trim()
        ? entry.agentDir.trim()
        : "";
    const effectiveAgentDir = explicitAgentDir
      ? explicitAgentDir
      : path.join(baseDir, "agents", id, "agent");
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

const assertWorkspaceClean = ({ fsModule, workspacePath }) => {
  const entries = fsModule.readdirSync(workspacePath, { withFileTypes: true });
  for (const entry of entries) {
    const entryPath = path.join(workspacePath, entry.name);
    const stat = fsModule.lstatSync(entryPath);
    if (stat.isSymbolicLink()) {
      throw new Error(`bobochang-kid workspace must not contain symlinks: ${entry.name}`);
    }
    if (kBobochangForbiddenWorkspaceFiles.includes(entry.name)) {
      throw new Error(
        `bobochang-kid workspace must not contain owner bootstrap file: ${entry.name}`,
      );
    }
    if (!kAllowedWorkspaceEntries.has(entry.name)) {
      throw new Error(
        `bobochang-kid workspace contains unexpected entry "${entry.name}"; refusing to reuse dirty directory`,
      );
    }
    if (!stat.isFile()) {
      throw new Error(`Expected regular file at ${entryPath}`);
    }
  }
};

const ensureCleanBobochangWorkspace = ({
  openclawDir,
  fsModule = fs,
  existingAgentPaths = new Map(),
}) => {
  const baseDir = path.resolve(String(openclawDir || ""));
  if (!fsModule.existsSync(baseDir)) {
    fsModule.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
  }
  const paths = resolveBobochangKidPaths({ openclawDir: baseDir });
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
  for (const [otherId, otherPaths] of existingAgentPaths.entries()) {
    if (isBobochangKidAgentId(otherId)) continue;
    for (const candidate of [otherPaths.workspace, otherPaths.agentDir]) {
      if (!candidate) continue;
      let resolvedOther = path.resolve(candidate);
      try {
        resolvedOther = fsModule.realpathSync(resolvedOther);
      } catch {}
      if (resolvedOther === realWorkspace || resolvedOther === realAgentDir) {
        throw new Error(
          `bobochang-kid paths must stay disjoint from agent "${otherId}"`,
        );
      }
    }
  }
  assertWorkspaceClean({ fsModule, workspacePath: realWorkspace });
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
    ? existingConfig.excludedAgentIds.map((id) => String(id || "").trim()).filter(Boolean)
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
  log = () => {},
} = {}) => {
  if (!openclawDir || typeof openclawDir !== "string") {
    throw new Error("openclawDir is required");
  }
  const baseDir = path.resolve(openclawDir);
  let seededPaths = null;
  let gbrainContextEngineUpdated = false;
  let relayGuardConfigured = false;
  let relayGuardConflict = false;
  let ownerAgentId = "main";

  const writeResult = updateOpenclawConfig({
    fsModule,
    openclawDir: baseDir,
    mutate: (cfg) => {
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

      const beforePaths = resolveEffectiveAgentPaths({
        cfg,
        openclawDir: baseDir,
      });

      seededPaths = ensureCleanBobochangWorkspace({
        openclawDir: baseDir,
        fsModule,
        existingAgentPaths: beforePaths,
      });

      const nonKidExisting = existingList.filter(
        (entry) => entry.id !== kBobochangKidAgentId,
      );

      let nextList;
      if (nonKidExisting.length === 0) {
        ownerAgentId = "main";
        const defaultWorkspace =
          typeof cfg.agents.defaults?.workspace === "string" &&
          cfg.agents.defaults.workspace.trim()
            ? cfg.agents.defaults.workspace.trim()
            : path.join(baseDir, "workspace");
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
          return {
            ...entry,
            ...(pinned?.workspace ? { workspace: pinned.workspace } : {}),
            ...(pinned?.agentDir ? { agentDir: pinned.agentDir } : {}),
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

      const afterPaths = resolveEffectiveAgentPaths({
        cfg: {
          ...cfg,
          agents: { ...cfg.agents, ownership: "explicit", list: nextList },
        },
        openclawDir: baseDir,
      });
      for (const [id, prior] of beforePaths.entries()) {
        if (isBobochangKidAgentId(id)) continue;
        const after = afterPaths.get(id);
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

      if (
        configureGbrainContextEngine ||
        hasGbrainContextEngineConfigured(cfg)
      ) {
        ensureGbrainContextEngineExcluded(cfg);
        gbrainContextEngineUpdated = true;
      }

      const effectiveRootDir = rootDir || path.dirname(baseDir);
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
      relayGuardConflict = guardResult.conflict;
      relayGuardConfigured = !guardResult.conflict;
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
    relayGuardConflict,
  };
};

const inspectBobochangKidProfile = ({
  openclawDir,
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

  checks.explicitOwnership = cfg.agents?.ownership === "explicit";
  if (!checks.explicitOwnership) {
    errors.push('agents.ownership must be "explicit"');
  }

  const systemAgentId = String(
    cfg.agents?.defaults?.systemAgent?.agentId || "",
  ).trim();
  checks.notSystemAgent = Boolean(systemAgentId) && !isBobochangKidAgentId(systemAgentId);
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

  const relayGuardEntry = cfg.plugins?.entries?.[kRelayGuardPluginId];
  checks.relayGuardEnabled = relayGuardEntry?.enabled === true;
  if (!checks.relayGuardEnabled) {
    errors.push("plugins.entries.relay-guard must be enabled");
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

  const workspacePath = String(kid?.workspace || expected.workspacePath);
  const agentDirPath = String(kid?.agentDir || expected.agentDirPath);
  let workspaceValid = false;
  let sentinelValid = false;
  try {
    const safeWs = assertSafePathSegments({
      fsModule,
      rootPath: baseDir,
      targetPath: workspacePath,
    });
    assertSafePathSegments({
      fsModule,
      rootPath: baseDir,
      targetPath: agentDirPath,
    });
    const wsStat = fsModule.lstatSync(safeWs);
    if (!wsStat.isSymbolicLink() && wsStat.isDirectory()) {
      assertWorkspaceClean({ fsModule, workspacePath: safeWs });
      workspaceValid = true;
      const sentinelPath = path.join(safeWs, kGbrainContextDisabledSentinel);
      const sentinelStat = fsModule.lstatSync(sentinelPath);
      sentinelValid = !sentinelStat.isSymbolicLink() && sentinelStat.isFile();
    }
  } catch (error) {
    errors.push(String(error?.message || error));
  }
  checks.workspaceClean = workspaceValid;
  checks.sentinelPresent = sentinelValid;
  if (!sentinelValid) {
    errors.push(`${kGbrainContextDisabledSentinel} sentinel missing or invalid in bobochang-kid workspace`);
  }

  return {
    ok: errors.length === 0,
    agentId: kBobochangKidAgentId,
    workspacePath,
    agentDirPath,
    sentinelPath: path.join(workspacePath, kGbrainContextDisabledSentinel),
    allowedTools: [...kBobochangKidAllowedTools],
    checks,
    errors,
  };
};

module.exports = {
  buildBobochangKidAgentEntry,
  resolveEffectiveAgentPaths,
  hasBobochangKidAgent,
  ensureCleanBobochangWorkspace,
  hasGbrainContextEngineConfigured,
  provisionBobochangKidProfile,
  inspectBobochangKidProfile,
};
