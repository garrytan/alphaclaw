const { normalizeThinkingDefaultValue } = require("../openclaw-thinking");
const { allowPrimaryModel } = require("../model-policy");
const path = require("path");
const { isBobochangKidAgentId } = require("../../plugin/relay-guard/policy");
const { resolveBobochangKidPaths } = require("../bobochang/constants");

const resolveViaExistingAncestor = (fsModule, target) => {
  const resolved = path.resolve(String(target || ""));
  if (!fsModule || typeof fsModule.realpathSync !== "function") return resolved;
  const tail = [];
  let current = resolved;
  while (true) {
    try {
      const real = fsModule.realpathSync(current);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch (error) {
      if (error?.code !== "ENOENT") return resolved;
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      tail.push(path.basename(current));
      current = parent;
    }
  }
};

const pathsOverlap = (a, b, fsModule = null) => {
  const left = fsModule ? resolveViaExistingAncestor(fsModule, a) : path.resolve(String(a || ""));
  const right = fsModule ? resolveViaExistingAncestor(fsModule, b) : path.resolve(String(b || ""));
  if (left === right) return true;
  const relAB = path.relative(left, right);
  if (relAB && !relAB.startsWith("..") && !path.isAbsolute(relAB)) return true;
  const relBA = path.relative(right, left);
  if (relBA && !relBA.startsWith("..") && !path.isAbsolute(relBA)) return true;
  return false;
};

const {
  resolveAgentWorkspacePath,
  loadConfig,
  saveConfig,
  cloneJson,
  withNormalizedAgentsConfig,
  isValidAgentId,
  resolveRequestedWorkspacePath,
  ensureAgentScaffold,
} = require("./shared");
const { getSafeStat } = require("./path-size");

const toTitleWords = (value = "") =>
  String(value || "")
    .trim()
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");

const getFallbackAgentName = (agentId = "") => {
  const normalizedAgentId = String(agentId || "").trim();
  if (!normalizedAgentId) return "Agent";
  const title = toTitleWords(normalizedAgentId) || normalizedAgentId;
  return `${title} Agent`;
};

const getAgentDisplayName = (agent = {}) =>
  String(agent?.identity?.name || "").trim() ||
  String(agent?.name || "").trim() ||
  getFallbackAgentName(agent?.id || "");

const toModelObject = (model) =>
  typeof model === "string" ? { primary: model } : { ...(model || {}) };

const primaryOf = (model) => toModelObject(model).primary;

const toReadableAgent = (agent = {}) => ({
  ...agent,
  id: String(agent.id || "").trim(),
  name: getAgentDisplayName(agent),
  default: !!agent.default,
});

const createAgentsDomain = ({ fsImpl, OPENCLAW_DIR, readPathSize }) => {
  const readAgentsConfig = () =>
    withNormalizedAgentsConfig({
      OPENCLAW_DIR,
      cfg: loadConfig({ fsImpl, OPENCLAW_DIR }),
    });

  const getAgentDefaults = () => {
    const cfg = readAgentsConfig();
    const thinkingDefault = cfg.agents?.defaults?.thinkingDefault;
    return {
      thinkingDefault:
        typeof thinkingDefault === "string" && thinkingDefault.trim()
          ? thinkingDefault.trim()
          : null,
    };
  };

  const listAgents = () => {
    const cfg = readAgentsConfig();
    return (cfg.agents?.list || []).map((entry) => toReadableAgent(entry));
  };

  const getAgent = (agentId) => {
    const normalized = String(agentId || "").trim();
    return listAgents().find((entry) => entry.id === normalized) || null;
  };

  const getAgentWorkspaceSize = async (agentId) => {
    const normalized = String(agentId || "").trim();
    const agent = getAgent(normalized);
    if (!agent) throw new Error(`Agent "${normalized}" not found`);
    const workspacePath = String(
      agent.workspace ||
        resolveAgentWorkspacePath({ OPENCLAW_DIR, agentId: normalized }),
    ).trim();
    if (!workspacePath) {
      return { workspacePath: "", exists: false, sizeBytes: 0 };
    }
    const stat = getSafeStat({ fsImpl, targetPath: workspacePath });
    if (!stat) {
      return { workspacePath, exists: false, sizeBytes: 0 };
    }
    return {
      workspacePath,
      exists: true,
      sizeBytes: await readPathSize({ targetPath: workspacePath }),
    };
  };

  const createAgent = (input = {}) => {
    const agentId = String(input.id || "").trim();
    if (!isValidAgentId(agentId)) {
      throw new Error(
        "Agent id must be lowercase letters, numbers, and hyphens only",
      );
    }
    if (isBobochangKidAgentId(agentId)) {
      throw new Error(
        'Agent "bobochang-kid" is a managed isolation profile; provision it with "alphaclaw bobochang provision"',
      );
    }

    const cfg = withNormalizedAgentsConfig({
      OPENCLAW_DIR,
      cfg: loadConfig({ fsImpl, OPENCLAW_DIR }),
    });
    const existing = cfg.agents.list.find((entry) => entry.id === agentId);
    if (existing) {
      throw new Error(`Agent "${agentId}" already exists`);
    }

    const workspacePath = resolveRequestedWorkspacePath({
      OPENCLAW_DIR,
      agentId,
      workspaceFolder: input.workspaceFolder,
    });
    const reservedKidPaths = resolveBobochangKidPaths({ openclawDir: OPENCLAW_DIR });
    if (
      pathsOverlap(workspacePath, reservedKidPaths.workspacePath) ||
      pathsOverlap(workspacePath, reservedKidPaths.workspacePath, fsImpl) ||
      pathsOverlap(workspacePath, reservedKidPaths.agentDirPath) ||
      pathsOverlap(workspacePath, reservedKidPaths.agentDirPath, fsImpl)
    ) {
      throw new Error(
        'Workspace path is reserved for the managed "bobochang-kid" isolation profile',
      );
    }
    const { workspacePath: scaffoldWorkspacePath, agentDirPath } =
      ensureAgentScaffold({
        fsImpl,
        workspacePath,
        OPENCLAW_DIR,
        agentId,
      });
    const requestedIdentity =
      input.identity && typeof input.identity === "object"
        ? { ...input.identity }
        : {};
    const requestedName = String(input.name || "").trim();
    const identityName =
      requestedName ||
      String(requestedIdentity.name || "").trim() ||
      getFallbackAgentName(agentId);
    const nextAgent = {
      id: agentId,
      default: false,
      workspace: scaffoldWorkspacePath,
      agentDir: agentDirPath,
      identity: {
        ...requestedIdentity,
        name: identityName,
      },
      ...(input.model ? { model: input.model } : {}),
    };
    allowPrimaryModel(cfg, primaryOf(nextAgent.model), nextAgent);
    cfg.agents.list = [...cfg.agents.list, nextAgent];
    saveConfig({ fsImpl, OPENCLAW_DIR, config: cfg });
    return toReadableAgent(nextAgent);
  };

  const updateAgent = async (agentId, patch = {}) => {
    const normalized = String(agentId || "").trim();
    if (isBobochangKidAgentId(normalized)) {
      throw new Error(
        'Agent "bobochang-kid" is a locked non-owner isolation profile and cannot be modified via generic agent updates',
      );
    }
    const normalizedThinking =
      patch.thinkingDefault === undefined || patch.thinkingDefault === null
        ? null
        : await normalizeThinkingDefaultValue(patch.thinkingDefault);
    const cfg = readAgentsConfig();
    const index = cfg.agents.list.findIndex((entry) => entry.id === normalized);
    if (index < 0) throw new Error(`Agent "${normalized}" not found`);
    const current = cfg.agents.list[index];
    const next = { ...current };
    const identityPatched =
      patch.identity !== undefined || patch.name !== undefined;
    if (identityPatched) {
      const baseIdentity =
        patch.identity !== undefined
          ? patch.identity && typeof patch.identity === "object"
            ? { ...patch.identity }
            : {}
          : current.identity && typeof current.identity === "object"
            ? { ...current.identity }
            : {};
      const requestedName =
        patch.name !== undefined
          ? String(patch.name || "").trim()
          : String(baseIdentity.name || "").trim();
      const fallbackLegacyName = String(current.name || "").trim();
      baseIdentity.name =
        requestedName || fallbackLegacyName || getFallbackAgentName(normalized);
      next.identity = baseIdentity;
      // Only remove legacy top-level name once identity.name is persisted.
      delete next.name;
    }
    if (patch.model !== undefined) {
      if (patch.model === null) {
        delete next.model;
      } else {
        next.model = { ...toModelObject(current.model), ...toModelObject(patch.model) };
        allowPrimaryModel(cfg, next.model.primary, next);
      }
    }
    if (patch.tools !== undefined) {
      if (patch.tools && typeof patch.tools === "object") {
        const toolsCfg = {};
        if (patch.tools.profile) toolsCfg.profile = String(patch.tools.profile);
        if (
          Array.isArray(patch.tools.alsoAllow) &&
          patch.tools.alsoAllow.length
        ) {
          toolsCfg.alsoAllow = patch.tools.alsoAllow.map(String);
        }
        if (Array.isArray(patch.tools.deny) && patch.tools.deny.length) {
          toolsCfg.deny = patch.tools.deny.map(String);
        }
        next.tools = toolsCfg;
      } else {
        delete next.tools;
      }
    }
    if (patch.thinkingDefault !== undefined) {
      if (patch.thinkingDefault === null) {
        delete next.thinkingDefault;
      } else {
        if (!normalizedThinking) {
          throw new Error("Invalid thinkingDefault value");
        }
        next.thinkingDefault = normalizedThinking;
      }
    }
    cfg.agents.list[index] = next;
    saveConfig({ fsImpl, OPENCLAW_DIR, config: cfg });
    return toReadableAgent(next);
  };

  const setDefaultAgent = (agentId) => {
    const normalized = String(agentId || "").trim();
    if (isBobochangKidAgentId(normalized)) {
      throw new Error(
        'Agent "bobochang-kid" is a non-owner isolation profile and cannot be set as the default agent',
      );
    }
    const cfg = withNormalizedAgentsConfig({
      OPENCLAW_DIR,
      cfg: loadConfig({ fsImpl, OPENCLAW_DIR }),
    });
    const exists = cfg.agents.list.some((entry) => entry.id === normalized);
    if (!exists) throw new Error(`Agent "${normalized}" not found`);
    cfg.agents.list = cfg.agents.list.map((entry) => ({
      ...entry,
      default: entry.id === normalized,
    }));
    saveConfig({ fsImpl, OPENCLAW_DIR, config: cfg });
    return cfg.agents.list.find((entry) => entry.id === normalized) || null;
  };

  return {
    listAgents,
    getAgent,
    getAgentDefaults,
    getAgentWorkspaceSize,
    createAgent,
    updateAgent,
    setDefaultAgent,
  };
};

module.exports = { createAgentsDomain };
