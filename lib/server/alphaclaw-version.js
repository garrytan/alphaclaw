const childProcess = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  kLatestVersionCacheTtlMs,
  kAlphaclawRegistryUrl,
  kIntentionalRestartExitCode,
  kNpmPackageRoot,
  kOpenclawUpdateCopyTimeoutMs,
  kRootDir,
  kOpenclawManagedDir,
} = require("./constants");
const { createManagedUpdateAttempts } = require("./managed-update-attempts");
const { submitManagedUpdate } = require("./managed-update-request");
const { waitForSignal } = require("./repair-operation");
const { isConfigUnreadableError } = require("./utils/config-unreadable");
const { getDeploymentEnvBaseline } = require("./deployment-only-env");
const {
  compareVersionParts,
  normalizeOpenclawVersion,
  resolveGithubRepoUrl,
} = require("./helpers");
const {
  resolveSelfDependency,
  resolveSelfUpdatePackage,
  looksLikeGitDependency,
} = require("./self-dependency");

const kGithubApiBaseUrl = "https://api.github.com/repos";
const kGithubRawBaseUrl = "https://raw.githubusercontent.com";
const kDefaultTemplateBranch = "main";
// Version-check fetches without a deadline hang the whole check (and any
// caller awaiting it) indefinitely when the upstream stalls.
const kVersionFetchTimeoutMs = 10_000;

const versionFetchAbortSignal = () => {
  try {
    return AbortSignal.timeout(kVersionFetchTimeoutMs);
  } catch {
    return undefined;
  }
};
const kRailwayTemplateRepoUrl =
  "https://github.com/chrysb/openclaw-railway-template.git";
const kRenderTemplateRepoUrl =
  "https://github.com/garrytan/openclaw-render-template.git";
const kApexTemplateRepoUrl =
  "https://github.com/chrysb/openclaw-apex-template.git";

const isNewerVersion = (latest, current) => {
  if (!latest || !current) return false;
  const parse = (value) => {
    const normalized = String(value || "").replace(/^v/, "").trim();
    const [core, prerelease = ""] = normalized.split("-", 2);
    const parts = core.split(".").map(Number);
    return {
      major: parts[0] || 0,
      minor: parts[1] || 0,
      patch: parts[2] || 0,
      prerelease,
    };
  };
  const latestParts = parse(latest);
  const currentParts = parse(current);
  if (latestParts.major !== currentParts.major) {
    return latestParts.major > currentParts.major;
  }
  if (latestParts.minor !== currentParts.minor) {
    return latestParts.minor > currentParts.minor;
  }
  if (latestParts.patch !== currentParts.patch) {
    return latestParts.patch > currentParts.patch;
  }
  if (!latestParts.prerelease && currentParts.prerelease) {
    return true;
  }
  return false;
};

const normalizeVersion = (value) => {
  const normalized = String(value || "").trim();
  return normalized || null;
};

const parseJsonResponse = async (response, fallbackMessage) => {
  const text = await response.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(text || fallbackMessage);
  }
  if (!response.ok) {
    throw new Error(
      data?.message ||
        data?.error ||
        text ||
        `${fallbackMessage} (${response.status})`,
    );
  }
  return data;
};

const kGithubTokenHosts = new Set([
  "api.github.com",
  "raw.githubusercontent.com",
]);

const isGithubTokenUrl = (rawUrl) => {
  try {
    const parsed = new URL(String(rawUrl || ""));
    return (
      parsed.protocol === "https:" &&
      kGithubTokenHosts.has(parsed.hostname.toLowerCase())
    );
  } catch {
    return false;
  }
};

const buildGithubHeaders = ({
  url,
  env = process.env,
  accept = "application/json",
} = {}) => {
  const headers = {
    Accept: accept,
    "User-Agent": "alphaclaw",
  };
  const token = String(env?.GITHUB_TOKEN || env?.GH_TOKEN || "").trim();
  if (token && isGithubTokenUrl(url)) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
};

const kNpmInstallAllowEnvKeys = new Set([
  "PATH",
  "HOME",
  "TMPDIR",
  "TMP",
  "TEMP",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "TERM",
  "TZ",
  "NODE_ENV",
  "NODE_EXTRA_CA_CERTS",
  "NODE_TLS_REJECT_UNAUTHORIZED",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "XDG_CACHE_HOME",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "all_proxy",
]);

const kNpmInstallAllowConfigKeys = new Set([
  "npm_config_registry",
  "npm_config_cache",
  "npm_config_proxy",
  "npm_config_https_proxy",
  "npm_config_noproxy",
  "npm_config_cafile",
  "npm_config_strict_ssl",
  "npm_config_offline",
  "npm_config_prefer_offline",
  "npm_config_prefer_online",
  "npm_config_loglevel",
  "npm_config_fetch_retries",
  "npm_config_fetch_timeout",
  "npm_config_fetch_retry_mintimeout",
  "npm_config_fetch_retry_maxtimeout",
  "npm_config_maxsockets",
]);

const buildNpmInstallEnv = (sourceEnv = process.env) => {
  const npmEnv = {};
  if (sourceEnv && typeof sourceEnv === "object") {
    for (const [key, value] of Object.entries(sourceEnv)) {
      if (value === undefined) continue;
      if (kNpmInstallAllowEnvKeys.has(key) || kNpmInstallAllowConfigKeys.has(key.toLowerCase())) {
        npmEnv[key] = value;
      }
    }
  }
  npmEnv.npm_config_update_notifier = "false";
  npmEnv.npm_config_fund = "false";
  npmEnv.npm_config_audit = "false";
  return npmEnv;
};

const tryStat = (fsImpl, target) => {
  try {
    return fsImpl.statSync(target);
  } catch {
    return null;
  }
};

const tryLstat = (fsImpl, target) => {
  try {
    return fsImpl.lstatSync(target);
  } catch {
    return null;
  }
};

const copyTreePreservingMissing = async (fsImpl, srcDir, dstDir) => {
  const fsp = fsImpl.promises;
  const entries = fsp?.readdir ? await fsp.readdir(srcDir) : fsImpl.readdirSync(srcDir);
  for (const entry of entries) {
    const srcPath = path.join(srcDir, entry);
    const dstPath = path.join(dstDir, entry);
    let dstStat = null;
    try {
      dstStat = fsp?.lstat ? await fsp.lstat(dstPath) : fsImpl.lstatSync(dstPath);
    } catch {}
    const stat = fsp?.lstat ? await fsp.lstat(srcPath) : fsImpl.lstatSync(srcPath);
    if (dstStat) {
      if (stat.isDirectory() && dstStat.isDirectory() && (entry === ".bin" || entry.startsWith("@"))) {
        await copyTreePreservingMissing(fsImpl, srcPath, dstPath);
      }
      continue;
    }
    if (stat.isSymbolicLink()) {
      const target = fsp?.readlink ? await fsp.readlink(srcPath) : fsImpl.readlinkSync(srcPath);
      if (fsp?.symlink) await fsp.symlink(target, dstPath);
      else fsImpl.symlinkSync(target, dstPath);
    } else if (stat.isDirectory()) {
      if (fsp?.mkdir) await fsp.mkdir(dstPath, { recursive: true, mode: 0o700 });
      else fsImpl.mkdirSync(dstPath, { recursive: true, mode: 0o700 });
      await copyTreePreservingMissing(fsImpl, srcPath, dstPath);
      try {
        if (fsp?.chmod) await fsp.chmod(dstPath, stat.mode & 0o777);
        else fsImpl.chmodSync(dstPath, stat.mode & 0o777);
      } catch {}
    } else if (stat.isFile()) {
      if (fsp?.copyFile) await fsp.copyFile(srcPath, dstPath);
      else fsImpl.copyFileSync(srcPath, dstPath);
      try {
        if (fsp?.chmod) await fsp.chmod(dstPath, stat.mode & 0o777);
        else fsImpl.chmodSync(dstPath, stat.mode & 0o777);
      } catch {}
    }
  }
};

const removeTreeBestEffort = async (fsImpl, target) => {
  try {
    if (fsImpl.promises?.rm) {
      await fsImpl.promises.rm(target, { recursive: true, force: true });
    } else {
      fsImpl.rmSync(target, { recursive: true, force: true });
    }
  } catch {}
};

const extractTemplateVersions = (pkg) => {
  const alphaclawSpec =
    pkg?.dependencies?.["alphaclaw"] || pkg?.dependencies?.["@chrysb/alphaclaw"];
  return {
    // A git-pinned template has no semver to compare against — report null so we
    // never surface a bogus "update available" from a git URL string.
    latestVersion: looksLikeGitDependency(alphaclawSpec)
      ? null
      : normalizeVersion(alphaclawSpec),
    latestOpenclawVersion: normalizeOpenclawVersion(pkg?.dependencies?.openclaw),
  };
};

const fetchLatestVersionFromRegistry = async ({ fetchImpl, version = null }) => {
  if (typeof fetchImpl !== "function") {
    throw new Error("Fetch is not available for AlphaClaw version checks");
  }
  const response = await fetchImpl(kAlphaclawRegistryUrl, {
    headers: {
      Accept: "application/vnd.npm.install-v1+json",
      "User-Agent": "alphaclaw",
    },
    signal: versionFetchAbortSignal(),
  });
  const data = await parseJsonResponse(
    response,
    "Failed to fetch latest AlphaClaw version",
  );
  const latestVersion =
    normalizeVersion(version) || normalizeVersion(data?.["dist-tags"]?.latest);
  const latestOpenclawVersion = latestVersion
    ? normalizeOpenclawVersion(
        data?.versions?.[latestVersion]?.dependencies?.openclaw,
      )
    : null;
  return { latestVersion, latestOpenclawVersion };
};

const fetchTemplatePackageVersions = async ({
  fetchImpl,
  repoUrl,
  branch = kDefaultTemplateBranch,
  env = process.env,
}) => {
  if (typeof fetchImpl !== "function") {
    throw new Error("Fetch is not available for template version checks");
  }
  const repoPath = resolveGithubRepoUrl(repoUrl);
  if (!repoPath) {
    throw new Error("Template repository is not configured");
  }
  const templateUrl = `${kGithubRawBaseUrl}/${repoPath}/${encodeURIComponent(branch)}/package.json`;
  const response = await fetchImpl(templateUrl, {
    headers: buildGithubHeaders({ url: templateUrl, env }),
    signal: versionFetchAbortSignal(),
  });
  const data = await parseJsonResponse(
    response,
    "Could not fetch the deployment template metadata",
  );
  const versions = extractTemplateVersions(data);
  if (!versions.latestOpenclawVersion && versions.latestVersion) {
    try {
      const registry = await fetchLatestVersionFromRegistry({
        fetchImpl,
        version: versions.latestVersion,
      });
      versions.latestOpenclawVersion = registry.latestOpenclawVersion || null;
    } catch {}
  }
  return versions;
};

const fetchTemplateHeadRef = async ({
  fetchImpl,
  repoUrl,
  branch = kDefaultTemplateBranch,
  env = process.env,
}) => {
  if (typeof fetchImpl !== "function") {
    throw new Error("Fetch is not available for template update requests");
  }
  const repoPath = resolveGithubRepoUrl(repoUrl);
  if (!repoPath) {
    throw new Error("Template repository is not configured");
  }
  const commitUrl = `${kGithubApiBaseUrl}/${repoPath}/commits/${encodeURIComponent(branch)}`;
  const response = await fetchImpl(commitUrl, {
    headers: buildGithubHeaders({
      url: commitUrl,
      env,
      accept: "application/vnd.github+json",
    }),
    signal: versionFetchAbortSignal(),
  });
  const data = await parseJsonResponse(
    response,
    "Could not fetch the deployment template metadata",
  );
  return normalizeVersion(data?.sha);
};

const createUpdateStrategy = ({
  action,
  provider,
  label,
  templateRepoUrl = "",
  templateBranch = kDefaultTemplateBranch,
  description,
  steps = [],
  primaryActionLabel,
  primaryActionUrl = "",
  managedUpdateUrl = "",
  managedUpdateToken = "",
}) => ({
  action,
  provider,
  label,
  templateRepoUrl,
  templateBranch,
  description: String(description || "").trim(),
  steps: Array.isArray(steps)
    ? steps.map((entry) => String(entry || "").trim()).filter(Boolean)
    : [],
  primaryActionLabel: String(primaryActionLabel || "").trim() || "Update now",
  primaryActionUrl: String(primaryActionUrl || "").trim(),
  managedUpdateUrl: String(managedUpdateUrl || "").trim(),
  managedUpdateToken: String(managedUpdateToken || "").trim(),
});

const buildRailwayDeploymentUrl = (env = process.env) => {
  const projectId = String(env.RAILWAY_PROJECT_ID || "").trim();
  const serviceId = String(env.RAILWAY_SERVICE_ID || "").trim();
  const environmentId = String(env.RAILWAY_ENVIRONMENT_ID || "").trim();
  if (!projectId) return "";
  const baseUrl = serviceId
    ? `https://railway.com/project/${projectId}/service/${serviceId}`
    : `https://railway.com/project/${projectId}`;
  return environmentId
    ? `${baseUrl}?environmentId=${encodeURIComponent(environmentId)}`
    : baseUrl;
};

const buildRenderDeploymentUrl = (env = process.env) => {
  const serviceId = String(env.RENDER_SERVICE_ID || "").trim();
  if (!serviceId) return "";
  return `https://dashboard.render.com/web/${encodeURIComponent(serviceId)}`;
};

const detectUpdateStrategy = ({
  env = process.env,
  fsImpl = fs,
  resolveSelfDependency: resolveSelfDependencyImpl = resolveSelfDependency,
} = {}) => {
  const deploymentProvider = String(env.ALPHACLAW_DEPLOYMENT_PROVIDER || "")
    .trim()
    .toLowerCase();
  const managedUpdateUrl = String(env.ALPHACLAW_MANAGED_UPDATE_URL || "").trim();
  const managedUpdateToken = String(
    env.ALPHACLAW_MANAGED_UPDATE_TOKEN || "",
  ).trim();
  const managedTemplateRepoUrl =
    String(env.ALPHACLAW_TEMPLATE_REPO_URL || "").trim() || kApexTemplateRepoUrl;
  const managedTemplateBranch =
    String(env.ALPHACLAW_TEMPLATE_BRANCH || "").trim() || kDefaultTemplateBranch;

  if (deploymentProvider === "apex" && managedUpdateUrl && managedUpdateToken) {
    return createUpdateStrategy({
      action: "managed-update",
      provider: "apex",
      label: "Apex",
      templateRepoUrl: managedTemplateRepoUrl,
      templateBranch: managedTemplateBranch,
      primaryActionLabel: "Update now",
      managedUpdateUrl,
      managedUpdateToken,
    });
  }

  if (deploymentProvider === "apex") {
    return createUpdateStrategy({
      action: "instructions",
      provider: "apex",
      label: "Apex",
      templateRepoUrl: managedTemplateRepoUrl,
      templateBranch: managedTemplateBranch,
      description:
        "This Apex deployment must be migrated to the managed updater before one-click updates are available.",
      primaryActionLabel: "Done",
    });
  }

  if (managedUpdateUrl && managedUpdateToken) {
    return createUpdateStrategy({
      action: "managed-update",
      provider: "apex",
      label: "Apex",
      templateRepoUrl: managedTemplateRepoUrl,
      templateBranch: managedTemplateBranch,
      primaryActionLabel: "Update now",
      managedUpdateUrl,
      managedUpdateToken,
    });
  }

  if (
    env.RAILWAY_ENVIRONMENT ||
    env.RAILWAY_PUBLIC_DOMAIN ||
    env.RAILWAY_STATIC_URL
  ) {
    const railwayDeploymentUrl = buildRailwayDeploymentUrl(env);
    return createUpdateStrategy({
      action: "instructions",
      provider: "railway",
      label: "Railway",
      templateRepoUrl: kRailwayTemplateRepoUrl,
      description:
        "Railway deployments update by syncing the latest template repo changes and redeploying the service.",
      steps: [
        "Open your Railway project and select the AlphaClaw service",
        "Update the upstream template/source repo to the latest commit on main",
        "Redeploy the service so AlphaClaw and OpenClaw update together",
      ],
      primaryActionLabel: railwayDeploymentUrl ? "Update on Railway" : "Done",
      primaryActionUrl: railwayDeploymentUrl,
    });
  }

  if (env.RENDER || env.RENDER_EXTERNAL_URL) {
    const renderDeploymentUrl = buildRenderDeploymentUrl(env);
    return createUpdateStrategy({
      action: "instructions",
      provider: "render",
      label: "Render",
      templateRepoUrl: kRenderTemplateRepoUrl,
      description:
        "Render deployments update by deploying the latest template commit.",
      steps: [
        "Open your Render service for this AlphaClaw deployment",
        "Click the arrow next to Manual Deploy",
        'Choose "Deploy latest commit"',
      ],
      primaryActionLabel: renderDeploymentUrl ? "Update on Render" : "Done",
      primaryActionUrl: renderDeploymentUrl,
    });
  }

  if (fsImpl.existsSync("/.dockerenv")) {
    return createUpdateStrategy({
      action: "instructions",
      provider: "container",
      label: "Container",
      description:
        "This AlphaClaw instance is running in a container. Rebuild or redeploy the container from the latest deployment template or image to apply updates.",
      steps: [
        "Pull the latest deployment template or image for this container",
        "Rebuild or redeploy the container with the updated bundle",
        "Restart the service after the new build is ready",
      ],
      primaryActionLabel: "Done",
    });
  }

  // Git-based installs (e.g. `"alphaclaw": "git+https://github.com/<owner>/alphaclaw.git#main"`)
  // can't be updated by `npm install <pkg>@latest` from the registry — updates come
  // from pulling the source and reinstalling/redeploying. Keep the in-place npm
  // self-update only when AlphaClaw is pinned to an npm version.
  const selfDep = resolveSelfDependencyImpl({ fsImpl });
  if (selfDep.isGit) {
    return createUpdateStrategy({
      action: "instructions",
      provider: "git",
      label: "Git source",
      description:
        "This AlphaClaw is installed from a git repository. Update by pulling the latest commit of your source repo and reinstalling (or redeploying), then restart AlphaClaw.",
      steps: [
        "Pull the latest commit of your AlphaClaw source repository",
        "Reinstall dependencies so the new version is built (npm install)",
        "Restart AlphaClaw to load the update",
      ],
      primaryActionLabel: "Done",
    });
  }

  // A source checkout, a tarball or a local path: npm has no newer copy of it.
  if (!resolveSelfUpdatePackage(selfDep)) {
    return createUpdateStrategy({
      action: "instructions",
      provider: "source",
      label: "Source install",
      description:
        "This AlphaClaw was not installed from npm. Update it from the source it was installed from, then restart AlphaClaw.",
      steps: [
        "Get the latest version of the checkout, package file or image you installed from",
        "Reinstall dependencies so the new version is built (npm install)",
        "Restart AlphaClaw to load the update",
      ],
      primaryActionLabel: "Done",
    });
  }

  return createUpdateStrategy({
    action: "self-update",
    provider: "self-hosted",
    label: "This install",
    description: `This will install the latest ${selfDep.key} package in place and restart AlphaClaw.`,
    steps: [
      "AlphaClaw will install the latest published package in place",
      "The process will restart after the new files are copied into node_modules",
    ],
    primaryActionLabel: "Update now",
  });
};

const createAlphaclawVersionService = ({
  readOpenclawVersion = () => null,
  env = process.env,
  fsImpl = fs,
  fetchImpl = global.fetch,
  drain = async () => {},
  markExiting = () => {},
  killGatewayNow = () => {},
  drainTimeoutMs = 10000,
  onRestart = () => {},
  resolveSelfDependency: resolveSelfDependencyImpl = resolveSelfDependency,
  managedDir = kOpenclawManagedDir,
  managedAttemptStore = null,
  insertWatchdogEvent = (event) => require("./db/watchdog").insertWatchdogEvent(event),
  managedPostTimeoutMs = undefined,
  metadataTimeoutMs = kVersionFetchTimeoutMs,
} = {}) => {
  let kRegistryStatusCache = {
    latestVersion: null,
    fetchedAt: 0,
  };
  const kTemplateStatusCache = new Map();
  let kUpdateInProgress = false;
  let activeManagedPostId = null;
  let recoveredAttempts = false;
  const managedAttempts = managedAttemptStore || createManagedUpdateAttempts({ managedDir, fsModule: fsImpl,
    onTransition: (attempt) => insertWatchdogEvent({ eventType: "managed_update", source: "alphaclaw_update",
      status: attempt.state, correlationId: attempt.id,
      details: { attemptId: attempt.id, state: attempt.state, ...(attempt.resolution ? { resolution: attempt.resolution } : {}) } }),
  });
  const readManagedAttempt = () => {
    if (!recoveredAttempts) {
      managedAttempts.recover();
      recoveredAttempts = true;
    }
    const attempt = managedAttempts.read();
    // A failed post-dispatch state write can leave submitting behind even
    // without a process restart. Once no local request owns it, preserve the
    // uncertainty and allow the same explicit provider-resolution flow.
    if (attempt?.state === "submitting" && !activeManagedPostId && !kUpdateInProgress) {
      return managedAttempts.transition(attempt.id, ["submitting"], "unknown") || managedAttempts.read();
    }
    return attempt;
  };
  // Missing/corrupt durable state must not prevent the dashboard/Doctor from
  // booting. Every status/mutation call re-reads and reports corruption.
  try { readManagedAttempt(); } catch {}
  // The bridge can restart this process after the local POST has settled.
  // Version changes, backups and dev repair must stay out of that window;
  // ordinary gateway restart and watchdog crash recovery remain available.
  const isDeploymentMutationBlocked = () => {
    if (kUpdateInProgress) return true;
    try { return managedAttempts.isBlocking(readManagedAttempt()); }
    catch { return true; }
  };
  const publicStrategy = (strategy) => {
    return Object.fromEntries(["action", "provider", "label", "templateRepoUrl", "templateBranch", "description",
      "steps", "primaryActionLabel", "primaryActionUrl"].map((key) => [key, strategy[key]]));
  };

  const readAlphaclawVersion = () => {
    try {
      const pkg = JSON.parse(
        fsImpl.readFileSync(path.join(kNpmPackageRoot, "package.json"), "utf8"),
      );
      return normalizeVersion(pkg.version);
    } catch {
      return null;
    }
  };

  const readTemplateStatus = async ({
    repoUrl,
    branch = kDefaultTemplateBranch,
    refresh = false,
  }) => {
    const cacheKey = `${resolveGithubRepoUrl(repoUrl)}#${branch}`;
    const now = Date.now();
    if (!refresh && kTemplateStatusCache.has(cacheKey)) {
      const cached = kTemplateStatusCache.get(cacheKey);
      if (now - cached.fetchedAt < kLatestVersionCacheTtlMs) {
        return cached;
      }
    }
    const payload = await fetchTemplatePackageVersions({
      fetchImpl,
      repoUrl,
      branch,
      env,
    });
    const next = { ...payload, fetchedAt: Date.now() };
    kTemplateStatusCache.set(cacheKey, next);
    return next;
  };

  const readRegistryStatus = async ({ refresh = false } = {}) => {
    const now = Date.now();
    if (
      !refresh &&
      kRegistryStatusCache.fetchedAt &&
      now - kRegistryStatusCache.fetchedAt < kLatestVersionCacheTtlMs
    ) {
      return kRegistryStatusCache;
    }
    const registry = await fetchLatestVersionFromRegistry({ fetchImpl });
    kRegistryStatusCache = {
      latestVersion: registry.latestVersion,
      latestOpenclawVersion: registry.latestOpenclawVersion,
      fetchedAt: Date.now(),
    };
    return kRegistryStatusCache;
  };

  const buildVersionStatus = ({
    strategy,
    latestVersion = null,
    latestOpenclawVersion = null,
    ok = true,
    error = "",
  }) => {
    const currentVersion = readAlphaclawVersion();
    const currentOpenclawVersion = normalizeOpenclawVersion(readOpenclawVersion());
    const alphaclawHasUpdate = isNewerVersion(latestVersion, currentVersion);
    // currentOpenclawVersion is null while the non-blocking version cache is
    // cold (first ~seconds after boot) — unknown must read as "no update",
    // not flash a false update badge / send an empty version to the updater.
    const openclawHasUpdate =
      strategy.templateRepoUrl && latestOpenclawVersion && currentOpenclawVersion
        ? compareVersionParts(latestOpenclawVersion, currentOpenclawVersion) > 0
        : false;
    return {
      ok,
      currentVersion,
      currentOpenclawVersion,
      latestVersion: normalizeVersion(latestVersion),
      latestOpenclawVersion: normalizeOpenclawVersion(latestOpenclawVersion),
      hasUpdate: Boolean(alphaclawHasUpdate || openclawHasUpdate),
      updateStrategy: publicStrategy(strategy),
      managedUpdateAttempt: readManagedAttempt(),
      ...(error ? { error: String(error || "").trim() } : {}),
    };
  };

  const installLatestAlphaclaw = () =>
    new Promise((resolve, reject) => {
      const selfDep = resolveSelfDependencyImpl({ fsImpl });
      const installDir = selfDep.installDir;
      const selfUpdate = resolveSelfUpdatePackage(selfDep);
      if (!selfUpdate) throw new Error("This AlphaClaw was not installed from npm");
      const selfUpdatePackage = `${selfUpdate.key}@${selfUpdate.spec}`;
      const tmpDir = fsImpl.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-update-"));
      let siblingStageDir = null;

      const cleanup = () => {
        try {
          fsImpl.rmSync(tmpDir, { recursive: true, force: true });
        } catch {}
        if (siblingStageDir) {
          try {
            fsImpl.rmSync(siblingStageDir, { recursive: true, force: true });
          } catch {}
          siblingStageDir = null;
        }
      };

      fsImpl.writeFileSync(
        path.join(tmpDir, "package.json"),
        JSON.stringify({
          private: true,
          dependencies: { [selfUpdate.key]: selfUpdate.spec },
        }),
      );

      const npmSourceEnv =
        env === process.env ? getDeploymentEnvBaseline() || env : env;
      const npmEnv = buildNpmInstallEnv(npmSourceEnv);

      console.log(
        `[alphaclaw] Running: npm install ${selfUpdatePackage} in temp dir (target: ${installDir})`,
      );
      childProcess.exec(
        "npm install --omit=dev --prefer-online --package-lock=false",
        {
          cwd: tmpDir,
          env: npmEnv,
          timeout: 180000,
        },
        (err, stdout, stderr) => {
          if (err) {
            const message = String(stderr || err.message || "").trim();
            console.log(
              `[alphaclaw] alphaclaw install error: ${message.slice(0, 200)}`,
            );
            cleanup();
            return reject(
              new Error(
                message || `Failed to install ${selfUpdatePackage}`,
              ),
            );
          }
          if (stdout?.trim()) {
            console.log(
              `[alphaclaw] alphaclaw install stdout: ${stdout.trim().slice(0, 300)}`,
            );
          }

          const src = path.join(tmpDir, "node_modules");
          const dest = path.join(installDir, "node_modules");

          const finishSuccess = () => {
            cleanup();
            console.log("[alphaclaw] alphaclaw install completed");
            resolve({ stdout: stdout?.trim(), stderr: stderr?.trim() });
          };

          const copyFallback = () => {
            childProcess.execFile(
              "cp",
              ["-af", `${src}/.`, `${dest}/`],
              { timeout: kOpenclawUpdateCopyTimeoutMs },
              (copyErr) => {
                cleanup();
                if (copyErr) {
                  console.log(
                    `[alphaclaw] alphaclaw copy error: ${(copyErr.message || "").slice(0, 200)}`,
                  );
                  return reject(
                    new Error(
                      `Failed to copy updated AlphaClaw files: ${copyErr.message}`,
                    ),
                  );
                }
                console.log("[alphaclaw] alphaclaw install completed");
                resolve({ stdout: stdout?.trim(), stderr: stderr?.trim() });
              },
            );
          };

          const atomicSwap = async (stageDir, destLstat) => {
            if (!destLstat) {
              try {
                fsImpl.renameSync(stageDir, dest);
                return { applied: true };
              } catch (renameErr) {
                if (renameErr?.code === "EXDEV" || renameErr?.code === "EBUSY") {
                  return { applied: false };
                }
                throw renameErr;
              }
            }
            await copyTreePreservingMissing(fsImpl, dest, stageDir);
            const backupDir = path.join(
              installDir,
              `.node_modules-prev-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            );
            try {
              fsImpl.renameSync(dest, backupDir);
            } catch (backupErr) {
              if (backupErr?.code === "EXDEV" || backupErr?.code === "EBUSY") {
                return { applied: false };
              }
              throw backupErr;
            }
            try {
              fsImpl.renameSync(stageDir, dest);
            } catch (swapErr) {
              try {
                fsImpl.renameSync(backupDir, dest);
              } catch (rollbackErr) {
                console.error(
                  `[alphaclaw] alphaclaw swap rollback failed (backup at ${backupDir}): ${rollbackErr?.message || rollbackErr}`,
                );
              }
              throw swapErr;
            }
            await removeTreeBestEffort(fsImpl, backupDir);
            return { applied: true };
          };

          const srcStat = tryStat(fsImpl, src);
          const installDirStat = tryStat(fsImpl, installDir);
          const destLstat = tryLstat(fsImpl, dest);
          const destCanSwap =
            !destLstat ||
            (destLstat.isDirectory() &&
              !destLstat.isSymbolicLink() &&
              destLstat.dev === installDirStat?.dev);

          if (!srcStat?.isDirectory() || !installDirStat?.isDirectory() || !destCanSwap) {
            return copyFallback();
          }

          if (srcStat.dev === installDirStat.dev) {
            Promise.resolve()
              .then(() => atomicSwap(src, destLstat))
              .then((swapped) => {
                if (swapped.applied) return finishSuccess();
                return copyFallback();
              })
              .catch((swapErr) => {
                cleanup();
                console.log(
                  `[alphaclaw] alphaclaw swap error: ${(swapErr.message || "").slice(0, 200)}`,
                );
                return reject(
                  new Error(
                    `Failed to swap updated AlphaClaw files: ${swapErr.message}`,
                  ),
                );
              });
            return;
          }

          try {
            siblingStageDir = fsImpl.mkdtempSync(
              path.join(installDir, ".node_modules-stage-"),
            );
          } catch (stageDirErr) {
            if (stageDirErr?.code === "EACCES" || stageDirErr?.code === "EROFS") {
              return copyFallback();
            }
            cleanup();
            console.log(
              `[alphaclaw] alphaclaw stage dir error: ${(stageDirErr?.message || "").slice(0, 200)}`,
            );
            return reject(
              new Error(
                `Failed to create staging directory for updated AlphaClaw files: ${stageDirErr?.message || stageDirErr}`,
              ),
            );
          }
          childProcess.execFile(
            "cp",
            ["-af", `${src}/.`, `${siblingStageDir}/`],
            { timeout: kOpenclawUpdateCopyTimeoutMs },
            (stageCopyErr) => {
              if (stageCopyErr) {
                cleanup();
                console.log(
                  `[alphaclaw] alphaclaw stage copy error: ${(stageCopyErr.message || "").slice(0, 200)}`,
                );
                return reject(
                  new Error(
                    `Failed to stage updated AlphaClaw files: ${stageCopyErr.message}`,
                  ),
                );
              }
              Promise.resolve()
                .then(() => atomicSwap(siblingStageDir, destLstat))
                .then((swapped) => {
                  if (swapped.applied) {
                    siblingStageDir = null;
                    return finishSuccess();
                  }
                  return copyFallback();
                })
                .catch((swapErr) => {
                  cleanup();
                  console.log(
                    `[alphaclaw] alphaclaw swap error: ${(swapErr.message || "").slice(0, 200)}`,
                  );
                  return reject(
                    new Error(
                      `Failed to swap updated AlphaClaw files: ${swapErr.message}`,
                    ),
                  );
                });
            },
          );
        },
      );
    });

  const updateManagedDeployment = async (strategy) => {
    let latestStatus;
    let latestRef;
    try {
      latestStatus = await waitForSignal(() => readTemplateStatus({
        repoUrl: strategy.templateRepoUrl, branch: strategy.templateBranch, refresh: true,
      }), AbortSignal.timeout(metadataTimeoutMs));
      latestRef = await waitForSignal(() => fetchTemplateHeadRef({
        fetchImpl, repoUrl: strategy.templateRepoUrl, branch: strategy.templateBranch, env,
      }), AbortSignal.timeout(metadataTimeoutMs));
      if (!latestRef) throw new Error("missing deployment ref");
    } catch {
      return { status: 502, body: { ok: false, code: "managed_update_preflight_failed",
        error: "Could not fetch deployment metadata. No update was submitted.", updateStrategy: publicStrategy(strategy) } };
    }
    const result = await submitManagedUpdate({
      attempts: managedAttempts, strategy, fetchImpl, timeoutMs: managedPostTimeoutMs,
      target: { publicRepo: resolveGithubRepoUrl(strategy.templateRepoUrl), ref: latestRef,
        alphaclawVersion: latestStatus.latestVersion || readAlphaclawVersion() || "",
        openclawVersion: latestStatus.latestOpenclawVersion || normalizeOpenclawVersion(readOpenclawVersion()) || "" },
      onDispatch: (id) => { activeManagedPostId = id; },
    });
    return { ...result, body: { ...result.body,
      previousVersion: readAlphaclawVersion(), currentVersion: readAlphaclawVersion(),
      currentOpenclawVersion: normalizeOpenclawVersion(readOpenclawVersion()),
      latestVersion: latestStatus.latestVersion, latestOpenclawVersion: latestStatus.latestOpenclawVersion,
      updateStrategy: publicStrategy(strategy),
    } };
  };

  const restartProcess = async () => {
    const onContainerPlatform =
      env.RAILWAY_ENVIRONMENT ||
      env.RENDER ||
      env.FLY_APP_NAME ||
      fsImpl.existsSync("/.dockerenv");
    // Latch the lifecycle's exiting state BEFORE the bounded drain below: a
    // SIGTERM/uncaughtException landing inside the ≤10s drain window must hit
    // gracefulExit's already-draining fast path (immediate exit with the
    // intended code) instead of starting a second concurrent drain and
    // exiting before the successor is up.
    try {
      markExiting(onContainerPlatform ? kIntentionalRestartExitCode : 0);
    } catch {}
    try {
      onRestart();
    } catch {}
    // Drain first (bounded): stop accepting requests, reap the managed
    // gateway child, flush logs — so neither exit path below orphans an
    // OpenClaw process or drops in-flight responses. On the respawn path this
    // also releases the port before the child tries to bind it.
    let drainTimedOut = false;
    let drainFailed = false;
    let drainTimer = null;
    const drainPromise = Promise.resolve()
      .then(() => drain())
      .catch(() => {
        drainFailed = true;
      });
    const drainDeadline = new Promise((resolve) => {
      drainTimer = setTimeout(() => {
        drainTimedOut = true;
        resolve();
      }, drainTimeoutMs);
      if (typeof drainTimer.unref === "function") drainTimer.unref();
    });
    try {
      await Promise.race([drainPromise, drainDeadline]);
    } finally {
      clearTimeout(drainTimer);
    }
    if (drainTimedOut || drainFailed) {
      console.error(
        drainTimedOut
          ? "[alphaclaw] Restart drain deadline exceeded — killing managed gateway child"
          : "[alphaclaw] Restart drain failed — killing managed gateway child",
      );
    }
    // Always run the synchronous last-ditch reap after drain settles: if the
    // deadline tripped, drain threw, or stopGatewayForShutdown swallowed a
    // ladder failure, any still-living managed gateway child must be killed
    // before exit/respawn (a clean stop already exited, making this a no-op).
    try {
      killGatewayNow();
    } catch {}
    if (onContainerPlatform) {
      console.log(
        `[alphaclaw] Restarting via container exit (intentional-restart code ${kIntentionalRestartExitCode})...`,
      );
      process.exit(kIntentionalRestartExitCode);
    }
    console.log("[alphaclaw] Spawning new process and exiting...");
    const { spawn } = require("child_process");
    // NOT stdio:"inherit": the respawned child outlives this process, and an
    // inherited stdout that was a pipe (alphaclaw start | tee, a supervisor's
    // capture) loses its reader when we exit — the child then dies on EPIPE
    // at its first log line, silently killing the update it was born to
    // finish. Route the child's output to a respawn log on the data volume;
    // its own initLogWriter takes over from there. Fall back to "ignore" if
    // the log file cannot be opened.
    let childStdio = "ignore";
    try {
      const fsMod = require("fs");
      const pathMod = require("path");
      const logPath = pathMod.join(kRootDir, "logs", "alphaclaw-respawn.log");
      fsMod.mkdirSync(pathMod.dirname(logPath), { recursive: true });
      const outFd = fsMod.openSync(logPath, "a");
      childStdio = ["ignore", outFd, outFd];
    } catch {}
    // The child boots from the deployment environment this process was
    // given, not from process.env: that holds this boot's .env values and
    // lacks keys a reload removed, and the child would record it as its
    // deployment baseline (a cleared .env key would come back from it).
    const child = spawn(process.argv[0], process.argv.slice(1), {
      detached: true,
      stdio: childStdio,
      env: getDeploymentEnvBaseline() || process.env,
    });
    child.unref();
    process.exit(0);
  };

  const getVersionStatus = async (refresh) => {
    readManagedAttempt();
    const strategy = detectUpdateStrategy({ env, fsImpl, resolveSelfDependency: resolveSelfDependencyImpl });
    try {
      if (strategy.provider === "git" || strategy.provider === "source") {
        // Git-sourced installs have no npm registry or template version to compare
        // against — updates come from redeploying the pinned ref. Report current
        // state without a remote version check.
        return buildVersionStatus({ strategy });
      }
      if (strategy.templateRepoUrl) {
        const status = await readTemplateStatus({
          repoUrl: strategy.templateRepoUrl,
          branch: strategy.templateBranch,
          refresh,
        });
        return buildVersionStatus({
          strategy,
          latestVersion: status.latestVersion,
          latestOpenclawVersion: status.latestOpenclawVersion,
        });
      }
      const status = await readRegistryStatus({ refresh });
      return buildVersionStatus({
        strategy,
        latestVersion: status.latestVersion,
        latestOpenclawVersion: status.latestOpenclawVersion,
      });
    } catch (err) {
      const cachedTemplateStatus = strategy.templateRepoUrl
        ? kTemplateStatusCache.get(
            `${resolveGithubRepoUrl(strategy.templateRepoUrl)}#${strategy.templateBranch}`,
          ) || {}
        : {};
      return buildVersionStatus({
        strategy,
        latestVersion:
          cachedTemplateStatus.latestVersion || kRegistryStatusCache.latestVersion,
        latestOpenclawVersion:
          cachedTemplateStatus.latestOpenclawVersion ||
          kRegistryStatusCache.latestOpenclawVersion,
        ok: false,
        error: err.message || "Failed to fetch latest AlphaClaw version",
      });
    }
  };

  const updateAlphaclaw = async () => {
    const strategy = detectUpdateStrategy({ env, fsImpl, resolveSelfDependency: resolveSelfDependencyImpl });
    if (kUpdateInProgress) {
      return {
        status: 409,
        body: { ok: false, error: "AlphaClaw update already in progress" },
      };
    }
    // Admission precedes metadata awaits for every strategy, including the
    // provider bridge. The durable record also gates after process restart.
    kUpdateInProgress = true;
    try {
      const attempt = readManagedAttempt();
      if (managedAttempts.isBlocking(attempt)) {
        kUpdateInProgress = false;
        return { status: 409, body: { ok: false, code: "managed_update_pending", managedUpdateAttempt: attempt,
          error: "Check the deployment provider and resolve the existing update before submitting another." } };
      }
    } catch (error) { kUpdateInProgress = false; throw error; }
    if (strategy.action === "managed-update") {
      try { return await updateManagedDeployment(strategy); }
      catch (error) {
        if (isConfigUnreadableError(error)) throw error;
        if (error.status === 409) return { status: 409, body: { ok: false, code: error.code,
          error: error.message, managedUpdateAttempt: error.managedUpdateAttempt } };
        return { status: 503, body: { ok: false, code: "managed_update_state_unavailable",
          error: "Could not persist the managed update state. Check the provider and refresh before retrying." } };
      } finally { kUpdateInProgress = false; }
    }
    if (strategy.action !== "self-update") {
      kUpdateInProgress = false;
      return {
        status: 409,
        body: {
          ok: false,
          error:
            strategy.description || "This deployment is updated outside AlphaClaw.",
          updateStrategy: publicStrategy(strategy),
        },
      };
    }

    kUpdateInProgress = true;
    const previousVersion = readAlphaclawVersion();
    try {
      await installLatestAlphaclaw();
      const markerPath = path.join(kRootDir, ".alphaclaw-update-pending");
      try {
        fsImpl.writeFileSync(
          markerPath,
          JSON.stringify({ from: previousVersion, ts: Date.now() }),
        );
        console.log(`[alphaclaw] Update marker written to ${markerPath}`);
      } catch (e) {
        console.log(`[alphaclaw] Could not write update marker: ${e.message}`);
      }
      kRegistryStatusCache = {
        latestVersion: null,
        fetchedAt: 0,
      };
      return {
        status: 200,
        body: {
          ok: true,
          previousVersion,
          restarting: true,
        },
      };
    } catch (err) {
      kUpdateInProgress = false;
      return {
        status: 500,
        body: { ok: false, error: err.message || "Failed to update AlphaClaw" },
      };
    }
  };

  const resolveManagedUpdate = ({ attemptId, confirmProviderChecked, outcome } = {}) => {
    if (confirmProviderChecked !== true || !["deployed", "not_deployed"].includes(outcome) ||
        typeof attemptId !== "string" || !/^[\w-]{1,100}$/.test(attemptId)) {
      return { status: 400, body: { ok: false, code: "invalid_resolution",
        error: "Confirm the provider has finished or cancelled, then select deployed or not_deployed." } };
    }
    if (activeManagedPostId === attemptId) return { status: 409, body: { ok: false, code: "attempt_in_flight",
      error: "The provider request is still in flight. Wait for its result before resolving this attempt." } };
    readManagedAttempt();
    try {
      const attempt = managedAttempts.resolve(attemptId, outcome);
      return { status: 200, body: { ok: true, managedUpdateAttempt: attempt } };
    } catch (error) {
      if (error.status !== 409) throw error;
      return { status: 409, body: { ok: false, code: error.code, error: error.message,
        managedUpdateAttempt: error.managedUpdateAttempt } };
    }
  };

  return {
    readAlphaclawVersion,
    getVersionStatus,
    updateAlphaclaw,
    resolveManagedUpdate,
    restartProcess,
    isUpdateInProgress: () => kUpdateInProgress,
    isDeploymentMutationBlocked,
  };
};

module.exports = {
  createAlphaclawVersionService,
  detectUpdateStrategy,
  buildNpmInstallEnv,
};
