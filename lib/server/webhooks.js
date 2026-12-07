const path = require("path");
const {
  readOpenclawConfig,
  resolveOpenclawConfigPath,
  updateOpenclawConfig,
} = require("./openclaw-config");
const { resolveDefaultAgentId } = require("./openclaw-config-migrations");
const { writeFileAtomic } = require("./utils/safe-file");

const kNamePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
// OpenClaw serves /hooks/wake and /hooks/agent itself, before any mapping or
// transform, and reads the raw payload (text, mode, agentId, sessionKey, ...).
// A mapping by either name never runs, and an /oauth alias onto one would let
// the caller steer the agent, so neither name can be created.
const kGatewayBuiltinHookNames = new Set(["wake", "agent"]);
const assertCreatableWebhookName = (name) => {
  if (kGatewayBuiltinHookNames.has(name)) {
    throw new Error(`Webhook name "${name}" is reserved by OpenClaw`);
  }
  return name;
};
const kTransformsDir = "hooks/transforms";
const kManagedWebhookConfigs = [
  {
    name: "gmail",
    preset: "gmail",
    description:
      "Managed by AlphaClaw Gmail Watch setup. Required for internal Gmail watch delivery.",
  },
];

const getConfigPath = ({ OPENCLAW_DIR }) =>
  resolveOpenclawConfigPath({ openclawDir: OPENCLAW_DIR });

const readConfig = ({ fs, constants }) => {
  const configPath = getConfigPath(constants);
  const cfg = readOpenclawConfig({
    fsModule: fs,
    openclawDir: constants.OPENCLAW_DIR,
    fallback: null,
  });
  if (!cfg) throw new Error("Could not read openclaw.json");
  return { cfg, configPath };
};

// Every openclaw.json mutation is ONE locked, fail-closed, atomic,
// agents-shape-preserving read-modify-write (fix wave F150): the raw
// writeFileSync pair this replaced ran unlocked, could tear the file, and —
// because readConfig normalizes `agents.entries` to `agents.list` — rewrote a
// beta install in the legacy shape. `mutate(cfg)` returns `{ changed, ...out }`;
// an unchanged config is not round-tripped (skipWrite).
const mutateConfig = ({ fs, constants }, mutate) => {
  // Webhooks never CREATE openclaw.json: a missing file means onboarding has
  // not run, and the pre-PR-7 error stands (updateOpenclawConfig would start
  // from {}). Unparseable-but-present surfaces as OPENCLAW_CONFIG_UNREADABLE.
  if (!fs.existsSync(getConfigPath(constants))) {
    throw new Error("Could not read openclaw.json");
  }
  let out = {};
  const { config } = updateOpenclawConfig({
    fsModule: fs,
    openclawDir: constants.OPENCLAW_DIR,
    mutate: (cfg) => {
      out = mutate(cfg) || {};
      return out.changed ? {} : { skipWrite: true };
    },
  });
  return { cfg: config, ...out };
};

const getTransformRelativePath = (name) =>
  `${kTransformsDir}/${name}/${name}-transform.mjs`;
const getTransformModulePath = (name) => `${name}/${name}-transform.mjs`;
const getTransformAbsolutePath = ({ OPENCLAW_DIR }, name) =>
  path.join(OPENCLAW_DIR, getTransformRelativePath(name));
const getTransformDirectoryRelativePath = (name) => `${kTransformsDir}/${name}`;
const getTransformDirectoryAbsolutePath = ({ OPENCLAW_DIR }, name) =>
  path.join(OPENCLAW_DIR, getTransformDirectoryRelativePath(name));
const normalizeTransformModulePath = ({ modulePath, name }) => {
  const rawModulePath = String(modulePath || "")
    .trim()
    .replace(/^\/+/, "");
  const fallbackModulePath = getTransformModulePath(name);
  const nextModulePath = rawModulePath || fallbackModulePath;
  if (nextModulePath.startsWith(`${kTransformsDir}/`)) {
    return nextModulePath.slice(kTransformsDir.length + 1);
  }
  return nextModulePath;
};

const ensureHooksRoot = (cfg) => {
  if (!cfg.hooks) cfg.hooks = {};
  if (!Array.isArray(cfg.hooks.mappings)) {
    cfg.hooks.mappings = [];
  }
  if (typeof cfg.hooks.enabled !== "boolean") cfg.hooks.enabled = true;
  if (typeof cfg.hooks.path !== "string" || !cfg.hooks.path.trim())
    cfg.hooks.path = "/hooks";
  if (typeof cfg.hooks.token !== "string" || !cfg.hooks.token.trim()) {
    cfg.hooks.token = "${WEBHOOK_TOKEN}";
  }
  if (
    typeof cfg.hooks.defaultSessionKey !== "string" ||
    !cfg.hooks.defaultSessionKey.trim()
  ) {
    cfg.hooks.defaultSessionKey = "hook:ingress";
  }
  if (typeof cfg.hooks.allowRequestSessionKey !== "boolean") {
    cfg.hooks.allowRequestSessionKey = false;
  }
  if (!Array.isArray(cfg.hooks.allowedSessionKeyPrefixes)) {
    cfg.hooks.allowedSessionKeyPrefixes = ["hook:"];
  }
  if (!cfg.hooks.allowedSessionKeyPrefixes.includes("hook:")) {
    cfg.hooks.allowedSessionKeyPrefixes = [
      ...cfg.hooks.allowedSessionKeyPrefixes,
      "hook:",
    ];
  }
  return cfg.hooks.mappings;
};

const getMappingHookName = (mapping) =>
  String(mapping?.match?.path || "").trim();
const normalizeMappingIdPart = (value) =>
  String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
const getMappingIdBase = (mapping, index) => {
  const hookPath = normalizeMappingIdPart(getMappingHookName(mapping));
  if (hookPath) return hookPath;
  const name = normalizeMappingIdPart(mapping?.name);
  if (name) return name;
  const source = normalizeMappingIdPart(mapping?.match?.source);
  if (source) return `source-${source}`;
  return `mapping-${index + 1}`;
};
const reserveUniqueMappingId = (baseId, usedIds) => {
  let candidate = baseId;
  let suffix = 2;
  while (usedIds.has(candidate)) {
    candidate = `${baseId}-${suffix}`;
    suffix += 1;
  }
  usedIds.add(candidate);
  return candidate;
};
const isWebhookMapping = (mapping) => !!getMappingHookName(mapping);
const findMappingIndexByName = (mappings, name) =>
  mappings.findIndex((mapping) => getMappingHookName(mapping) === name);

const validateWebhookName = (name) => {
  const normalized = String(name || "")
    .trim()
    .toLowerCase();
  if (!normalized) throw new Error("Webhook name is required");
  if (!kNamePattern.test(normalized)) {
    throw new Error(
      "Webhook name must be lowercase letters, numbers, and hyphens",
    );
  }
  return normalized;
};

const normalizeDestination = (destination = null) => {
  if (!destination || typeof destination !== "object") return null;
  const channel = String(destination?.channel || "").trim();
  const to = String(destination?.to || "").trim();
  const agentId = String(destination?.agentId || "").trim();
  if (!channel && !to) return null;
  if (!channel || !to) {
    throw new Error("destination.channel and destination.to are required");
  }
  return {
    channel,
    to,
    ...(agentId ? { agentId } : {}),
  };
};

const resolveTransformPathFromMapping = (name, mapping) => {
  const modulePath = normalizeTransformModulePath({
    modulePath: mapping?.transform?.module,
    name,
  });
  return `${kTransformsDir}/${modulePath}`;
};

const normalizeMappingTransformModules = (mappings) => {
  let changed = false;
  for (const mapping of mappings || []) {
    const name = getMappingHookName(mapping);
    if (!name) continue;
    const normalizedModulePath = normalizeTransformModulePath({
      modulePath: mapping?.transform?.module,
      name,
    });
    if (
      !mapping.transform ||
      mapping.transform.module !== normalizedModulePath
    ) {
      mapping.transform = {
        ...(mapping.transform || {}),
        module: normalizedModulePath,
      };
      changed = true;
    }
  }
  return changed;
};

const ensureWebhookMappingIds = ({ fs, constants }) => {
  const { updatedIds } = mutateConfig({ fs, constants }, (cfg) => {
    const mappings = Array.isArray(cfg?.hooks?.mappings)
      ? cfg.hooks.mappings
      : [];
    const usedIds = new Set(
      mappings
        .map((mapping) => String(mapping?.id || "").trim())
        .filter(Boolean),
    );
    const updatedIds = [];
    for (const [index, mapping] of mappings.entries()) {
      if (!mapping || typeof mapping !== "object" || Array.isArray(mapping)) {
        continue;
      }
      if (String(mapping?.id || "").trim()) continue;
      const id = reserveUniqueMappingId(
        getMappingIdBase(mapping, index),
        usedIds,
      );
      mapping.id = id;
      updatedIds.push(id);
    }
    return { changed: updatedIds.length > 0, updatedIds };
  });
  return { changed: updatedIds.length > 0, updatedIds };
};

const buildDefaultTransformSource = (name) => {
  return [
    "export default async function transform(payload, context) {",
    "  const data = payload.payload || payload;",
    "  return {",
    "    message: data.message,",
    `    name: data.name || "${name}",`,
    '    wakeMode: data.wakeMode || "now",',
    "  };",
    "}",
    "",
  ].join("\n");
};

const ensureWebhookTransform = ({
  fs,
  constants,
  name,
  source = "",
  destination = null,
  forceWrite = false,
}) => {
  const webhookName = validateWebhookName(name);
  const transformAbsolutePath = getTransformAbsolutePath(
    constants,
    webhookName,
  );
  fs.mkdirSync(path.dirname(transformAbsolutePath), { recursive: true });
  if (fs.existsSync(transformAbsolutePath) && !forceWrite) {
    return { changed: false, path: transformAbsolutePath };
  }
  writeFileAtomic(
    transformAbsolutePath,
    String(source || "").trim()
      ? `${String(source).replace(/\s+$/, "")}\n`
      : buildDefaultTransformSource(webhookName),
    { fsModule: fs },
  );
  return { changed: true, path: transformAbsolutePath };
};

const ensureWebhookMapping = ({ cfg, name, mapping = {} }) => {
  const webhookName = validateWebhookName(name);
  const mappings = ensureHooksRoot(cfg);
  const normalizedModulesChanged = normalizeMappingTransformModules(mappings);
  const index = findMappingIndexByName(mappings, webhookName);
  const defaults = {
    id: webhookName,
    match: { path: webhookName },
    action: "agent",
    name: webhookName,
    wakeMode: "now",
    transform: { module: getTransformModulePath(webhookName) },
  };
  if (index === -1) {
    mappings.push({
      ...defaults,
      ...mapping,
      id: webhookName,
      match: { ...defaults.match, ...(mapping.match || {}) },
      transform: { ...defaults.transform, ...(mapping.transform || {}) },
    });
    return { changed: true, created: true, normalizedModulesChanged };
  }
  const current = mappings[index] || {};
  const next = {
    ...current,
    ...mapping,
    id: webhookName,
    match: {
      ...(current.match || {}),
      ...(mapping.match || {}),
      path: webhookName,
    },
    action: mapping.action || current.action || defaults.action,
    wakeMode: mapping.wakeMode || current.wakeMode || defaults.wakeMode,
    transform: {
      ...(current.transform || {}),
      ...(mapping.transform || {}),
      module:
        String(mapping?.transform?.module || "").trim() ||
        String(current?.transform?.module || "").trim() ||
        defaults.transform.module,
    },
  };
  if (JSON.stringify(current) !== JSON.stringify(next)) {
    mappings[index] = next;
    return { changed: true, created: false, normalizedModulesChanged };
  }
  return {
    changed: normalizedModulesChanged,
    created: false,
    normalizedModulesChanged,
  };
};

const { isBobochangKidAgentId } = require("../plugin/relay-guard/policy");

const resolveWebhookAgentId = ({ cfg, requestedAgentId = "" }) => {
  const normalizedRequested = String(requestedAgentId || "").trim();
  if (normalizedRequested && isBobochangKidAgentId(normalizedRequested)) {
    throw new Error(
      'Agent "bobochang-kid" is a non-owner isolation profile and cannot be targeted by external webhooks',
    );
  }
  const agents = Array.isArray(cfg?.agents?.list) ? cfg.agents.list : [];
  if (
    normalizedRequested &&
    agents.some((entry) => String(entry?.id || "").trim() === normalizedRequested)
  ) {
    return normalizedRequested;
  }
  return resolveDefaultAgentId(cfg);
};

const listManagedWebhooksFromConfig = ({ cfg }) => {
  const presets = Array.isArray(cfg?.hooks?.presets) ? cfg.hooks.presets : [];
  return kManagedWebhookConfigs
    .filter((managed) => presets.includes(managed.preset))
    .map((managed) => ({
      name: managed.name,
      enabled: true,
      createdAt: null,
      path: `/hooks/${managed.name}`,
      transformPath: null,
      transformExists: true,
      managed: true,
      managedReason: managed.description,
    }));
};

const isManagedWebhook = ({ cfg, name }) => {
  const normalized = String(name || "")
    .trim()
    .toLowerCase();
  if (!normalized) return false;
  return listManagedWebhooksFromConfig({ cfg }).some(
    (webhook) => webhook.name === normalized,
  );
};

const listWebhooks = ({ fs, constants }) => {
  const { cfg } = readConfig({ fs, constants });
  const mappings = ensureHooksRoot(cfg);
  const managedWebhooks = listManagedWebhooksFromConfig({ cfg });
  const managedByName = new Map(
    managedWebhooks.map((item) => [item.name, item]),
  );
  const mappingWebhooks = mappings.filter(isWebhookMapping).map((mapping) => {
    const name = getMappingHookName(mapping);
    const managed = managedByName.get(name);
    const transformPath = resolveTransformPathFromMapping(name, mapping);
    const transformAbsolutePath = path.join(
      constants.OPENCLAW_DIR,
      transformPath,
    );
    let createdAt = null;
    try {
      const stat = fs.statSync(transformAbsolutePath);
      createdAt =
        stat.birthtime?.toISOString?.() || stat.ctime?.toISOString?.() || null;
    } catch {}
    return {
      name,
      enabled: true,
      createdAt,
      path: `/hooks/${name}`,
      transformPath,
      transformExists: fs.existsSync(transformAbsolutePath),
      deliver: Boolean(mapping?.deliver),
      channel: String(mapping?.channel || "").trim(),
      to: String(mapping?.to || "").trim(),
      agentId: String(mapping?.agentId || "").trim(),
      managed: Boolean(managed),
      managedReason: managed?.managedReason || "",
    };
  });
  const mappingNames = new Set(mappingWebhooks.map((item) => item.name));
  const syntheticManagedWebhooks = managedWebhooks.filter(
    (item) => !mappingNames.has(item.name),
  );
  return [...mappingWebhooks, ...syntheticManagedWebhooks].sort((a, b) =>
    a.name.localeCompare(b.name),
  );
};

const getWebhookDetail = ({ fs, constants, name }) => {
  const webhookName = validateWebhookName(name);
  const hooks = listWebhooks({ fs, constants });
  const detail = hooks.find((item) => item.name === webhookName);
  if (!detail) return null;
  if (detail.managed || !detail.transformPath) {
    return {
      ...detail,
      transformExists: true,
    };
  }
  const transformAbsolutePath = path.join(
    constants.OPENCLAW_DIR,
    detail.transformPath,
  );
  return {
    ...detail,
    transformExists: fs.existsSync(transformAbsolutePath),
  };
};

const createWebhook = ({
  fs,
  constants,
  name,
  upsert = false,
  allowManagedName = false,
  mapping = {},
  transformSource = "",
  destination = null,
  overwriteTransform = false,
}) => {
  const webhookName = assertCreatableWebhookName(validateWebhookName(name));
  const normalizedDestination = normalizeDestination(destination);
  mutateConfig({ fs, constants }, (cfg) => {
    if (!allowManagedName && isManagedWebhook({ cfg, name: webhookName })) {
      throw new Error(
        `Webhook "${webhookName}" is managed and cannot be created manually`,
      );
    }
    const existingMappings = ensureHooksRoot(cfg);
    const exists = findMappingIndexByName(existingMappings, webhookName) !== -1;
    if (exists && !upsert) {
      throw new Error(`Webhook "${webhookName}" already exists`);
    }
    const agentId = resolveWebhookAgentId({
      cfg,
      requestedAgentId:
        String(mapping?.agentId || "").trim() ||
        String(normalizedDestination?.agentId || "").trim(),
    });
    const resolvedMapping = {
      ...mapping,
      deliver: true,
      channel:
        String(mapping?.channel || "").trim() ||
        String(normalizedDestination?.channel || "").trim() ||
        "last",
      ...(String(mapping?.to || "").trim() || String(normalizedDestination?.to || "").trim()
        ? {
            to:
              String(mapping?.to || "").trim() ||
              String(normalizedDestination?.to || "").trim(),
          }
        : {}),
      agentId,
    };
    const ensuredMapping = ensureWebhookMapping({
      cfg,
      name: webhookName,
      mapping: resolvedMapping,
    });
    const ensuredTransform = ensureWebhookTransform({
      fs,
      constants,
      name: webhookName,
      source: transformSource,
      destination: normalizedDestination,
      forceWrite: overwriteTransform,
    });
    return { changed: ensuredMapping.changed || ensuredTransform.changed || !exists };
  });
  return getWebhookDetail({ fs, constants, name: webhookName });
};

const updateWebhookDestination = ({ fs, constants, name, destination = null }) => {
  const webhookName = validateWebhookName(name);
  const normalizedDestination = normalizeDestination(destination);
  mutateConfig({ fs, constants }, (cfg) => {
    if (isManagedWebhook({ cfg, name: webhookName })) {
      throw new Error(
        `Webhook "${webhookName}" is managed and cannot be updated manually`,
      );
    }
    const mappings = ensureHooksRoot(cfg);
    const normalizedModulesChanged = normalizeMappingTransformModules(mappings);
    const index = findMappingIndexByName(mappings, webhookName);
    if (index === -1) {
      throw new Error("Webhook not found");
    }
    const current = mappings[index] || {};
    const agentId = resolveWebhookAgentId({
      cfg,
      requestedAgentId:
        String(normalizedDestination?.agentId || "").trim() ||
        String(current?.agentId || "").trim(),
    });
    const next = {
      ...current,
      id: webhookName,
      deliver: true,
      channel:
        String(normalizedDestination?.channel || "").trim() ||
        "last",
      agentId,
    };
    if (String(normalizedDestination?.to || "").trim()) {
      next.to = String(normalizedDestination.to).trim();
    } else {
      delete next.to;
    }
    const changed = JSON.stringify(current) !== JSON.stringify(next);
    if (changed) {
      mappings[index] = next;
    }
    return { changed: changed || normalizedModulesChanged };
  });
  return getWebhookDetail({ fs, constants, name: webhookName });
};

const deleteWebhook = ({ fs, constants, name, deleteTransformDir = false }) => {
  const webhookName = validateWebhookName(name);
  const { outcome } = mutateConfig({ fs, constants }, (cfg) => {
    if (isManagedWebhook({ cfg, name: webhookName })) {
      return { changed: false, outcome: "managed" };
    }
    const mappings = ensureHooksRoot(cfg);
    const normalizedModules = normalizeMappingTransformModules(mappings);
    const index = findMappingIndexByName(mappings, webhookName);
    if (index === -1) {
      return { changed: normalizedModules, outcome: "missing" };
    }
    mappings.splice(index, 1);
    return { changed: true, outcome: "removed" };
  });
  if (outcome === "managed") {
    return {
      removed: false,
      managed: true,
      deletedTransformDir: false,
    };
  }
  if (outcome === "missing") return false;
  let deletedTransformDir = false;
  if (deleteTransformDir) {
    const transformDirAbsolutePath = getTransformDirectoryAbsolutePath(
      constants,
      webhookName,
    );
    if (fs.existsSync(transformDirAbsolutePath)) {
      fs.rmSync(transformDirAbsolutePath, { recursive: true, force: true });
      deletedTransformDir = !fs.existsSync(transformDirAbsolutePath);
      if (!deletedTransformDir) {
        throw new Error(
          `Failed to delete transform directory: ${getTransformDirectoryRelativePath(webhookName)}`,
        );
      }
    }
  }
  return {
    removed: true,
    deletedTransformDir,
  };
};

// The webhook middleware asks whether a hook name is configured on every
// non-2xx delivery (GST-1743: rejections for unknown names write no log row).
// Reading openclaw.json each time let a burst of rejected deliveries turn
// into a burst of config reads, so the name list is cached briefly (ALPH-71).
// A read error is not cached and counts every name as known, as before.
// What a hook's mapping and transform could read from the request, for the
// Sender verification warning (signed deliveries forward only the signed
// headers and the sender's own signature header).
const getWebhookRequestSources = ({ fs, constants, name }) => {
  const { cfg } = readConfig({ fs, constants });
  const mapping = ensureHooksRoot(cfg).find((item) => getMappingHookName(item) === name);
  if (!mapping) return [];
  const sources = [JSON.stringify(mapping)];
  try {
    sources.push(fs.readFileSync(path.join(constants.OPENCLAW_DIR, resolveTransformPathFromMapping(name, mapping)), "utf8"));
  } catch {}
  return sources;
};

const kKnownHookCacheTtlMs = 5000;
const createKnownHookChecker = ({
  listHookNames,
  ttlMs = kKnownHookCacheTtlMs,
  now = () => performance.now(),
}) => {
  let names = null;
  let readAt = 0;
  return (hookName) => {
    const nowMs = now();
    if (!names || nowMs - readAt > ttlMs) {
      try {
        names = new Set(listHookNames());
        readAt = nowMs;
      } catch {
        names = null;
        return true;
      }
    }
    return names.has(hookName);
  };
};

module.exports = {
  kGatewayBuiltinHookNames,
  assertCreatableWebhookName,
  ensureWebhookMappingIds,
  createKnownHookChecker,
  listWebhooks,
  getWebhookDetail,
  getWebhookRequestSources,
  createWebhook,
  updateWebhookDestination,
  deleteWebhook,
  validateWebhookName,
  getTransformRelativePath,
};
