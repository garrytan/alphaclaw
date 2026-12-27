const path = require("path");
const { writeFileAtomic } = require("../utils/safe-file");
const { invalidateOpenclawConfigCache } = require("../openclaw-config");
const { kSetupDir } = require("../constants");
const {
  resolveConfigIncludes,
  resolveImportedConfigPaths,
} = require("./import/import-config");
const { validateOnboardingInput } = require("./validation");
const {
  ensureGithubRepoAccessible,
  verifyGithubRepoForOnboarding,
  cloneRepoToTemp,
} = require("./github");
const {
  buildOnboardArgs,
  snapshotExternalChannelConfigs,
  writeManagedImportOpenclawConfig,
  writeSanitizedOpenclawConfig,
} = require("./openclaw");
const {
  ensureOpenclawRuntimeArtifacts,
  syncBootstrapPromptFiles,
} = require("./workspace");
const {
  installHourlyGitSyncScript,
  installHourlyGitSyncCron,
} = require("./cron");
const { migrateManagedInternalFiles } = require("../internal-files-migration");
const { installGogCliSkill } = require("../gog-skill");
const { ensureManagedExecDefaults } = require("../exec-defaults-config");
const { deleteChannelPairingRows } = require("../openclaw-state-era");
const { ensureOwnedProviders: ensureOwnedProvidersDefault } = require("../providers/ensure");
const { listApiKeyProviders } = require("../auth-profiles");
const {
  EnvFileReadError,
  readEnvFile: defaultReadEnvFile,
  readEnvFileStrict: defaultReadEnvFileStrict,
  writeEnvFile: defaultWriteEnvFile,
  updateEnvFile: defaultUpdateEnvFile,
} = require("../env");
const { isConfigUnreadableError } = require("../utils/config-unreadable");
const { createAsyncMutex } = require("../utils/async-mutex");

const kPlaceholderEnvValue = "placeholder";
const kEnvRefPattern = /\$\{([A-Z_][A-Z0-9_]*)\}/g;
const kImportedPairingKeys = ["allowFrom", "groupAllowFrom"];

const upsertEnvVar = (items, key, value) => {
  const normalizedKey = String(key || "").trim();
  if (!normalizedKey) return items;
  const normalizedValue = String(value || "");
  const existing = items.find((entry) => entry.key === normalizedKey);
  if (existing) {
    existing.value = normalizedValue;
    return items;
  }
  items.push({ key: normalizedKey, value: normalizedValue });
  return items;
};

const removeEnvVar = (items, key) => {
  const normalizedKey = String(key || "").trim();
  if (!normalizedKey) return items;
  const idx = items.findIndex((entry) => entry.key === normalizedKey);
  if (idx !== -1) items.splice(idx, 1);
  return items;
};

const applySubmittedEnvVars = (items, vars = []) => {
  for (const entry of vars || []) {
    const key = String(entry?.key || "").trim();
    if (!key || key === "GITHUB_WORKSPACE_REPO") continue;
    const value = String(entry?.value || "");
    if (value) {
      upsertEnvVar(items, key, value);
    } else {
      removeEnvVar(items, key);
    }
  }
  return items;
};

const pruneConflictingProviderAuthVars = (items, { selectedProvider, varMap }) => {
  if (selectedProvider !== "anthropic") return items;
  const hasAnthropicToken = !!String(varMap.ANTHROPIC_TOKEN || "").trim();
  const hasAnthropicApiKey = !!String(varMap.ANTHROPIC_API_KEY || "").trim();
  if (hasAnthropicToken && !hasAnthropicApiKey) {
    removeEnvVar(items, "ANTHROPIC_API_KEY");
  } else if (hasAnthropicApiKey && !hasAnthropicToken) {
    removeEnvVar(items, "ANTHROPIC_TOKEN");
  }
  return items;
};

const clearImportedChannelPairingState = (channelsRoot) => {
  if (!channelsRoot || typeof channelsRoot !== "object") return false;
  let changed = false;
  for (const [channelKey, channelConfig] of Object.entries(channelsRoot)) {
    if (!channelConfig || typeof channelConfig !== "object") continue;
    if (
      channelKey === "telegram" &&
      Object.prototype.hasOwnProperty.call(channelConfig, "accounts")
    ) {
      delete channelConfig.accounts;
      changed = true;
    }
    for (const pairingKey of kImportedPairingKeys) {
      if (
        Object.prototype.hasOwnProperty.call(channelConfig, pairingKey) &&
        (!Array.isArray(channelConfig[pairingKey]) ||
          channelConfig[pairingKey].length > 0)
      ) {
        channelConfig[pairingKey] = [];
        changed = true;
      }
    }
    if (
      channelConfig.dmPolicy === "allowlist" &&
      (!Array.isArray(channelConfig.allowFrom) ||
        channelConfig.allowFrom.length === 0)
    ) {
      channelConfig.dmPolicy = "pairing";
      changed = true;
    }
  }
  return changed;
};

const clearImportedCredentialPairings = ({ fs, openclawDir }) => {
  // Security-relevant on workspace import: an imported repo may carry the
  // previous deployment's pairings, which must not stay live here. On
  // openclaw >= 2026.9.1-beta.1 the gateway imports the legacy files into the
  // state db (and deletes them), so clear the sqlite rows too — emptying the
  // JSON alone would leave the imported allowlists authorized. Best-effort:
  // on a file-era box the tables are empty and this is a no-op.
  for (const channel of ["telegram", "discord", "slack", "whatsapp", "clickclack", "buzz"]) {
    try {
      const result = deleteChannelPairingRows({ openclawDir, channel });
      if (result?.ok === false) {
        // Security-relevant failure: the imported deployment's allowlists may
        // stay live in the state db. Loud, never silent — the operator can
        // clear them manually or re-run the import.
        console.error(
          `[onboard] Could not clear imported ${channel} pairings from the state db: ${result.error} — the imported allowlists may still be authorized; retry or clear them manually`,
        );
      }
    } catch (error) {
      console.error(
        `[onboard] Could not clear imported ${channel} pairings from the state db: ${error.message}`,
      );
    }
  }
  const credentialsDir = path.join(openclawDir, "credentials");
  if (!fs.existsSync(credentialsDir)) return;
  let entries = [];
  try {
    entries = fs.readdirSync(credentialsDir);
  } catch {
    return;
  }
  for (const entry of entries) {
    const fileName = typeof entry === "string" ? entry : entry?.name;
    if (!fileName || !fileName.endsWith("-allowFrom.json")) continue;
    const filePath = path.join(credentialsDir, fileName);
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (!parsed || typeof parsed !== "object") continue;
      if (Array.isArray(parsed.allowFrom) && parsed.allowFrom.length === 0) {
        continue;
      }
      parsed.allowFrom = [];
      writeFileAtomic(filePath, JSON.stringify(parsed, null, 2), { fsModule: fs, mode: 0o600 });
    } catch (error) {
      // An imported authorization we could not clear stays LIVE — say so
      // (fix wave F186) instead of swallowing it.
      console.warn(
        `[onboard] could not clear imported pairing allowFrom in ${filePath}: ${error?.message || error}`,
      );
    }
  }
};

const collectEnvRefs = (value, found = new Set()) => {
  if (typeof value === "string") {
    for (const match of value.matchAll(kEnvRefPattern)) {
      found.add(match[1]);
    }
    return found;
  }
  if (Array.isArray(value)) {
    value.forEach((entry) => collectEnvRefs(entry, found));
    return found;
  }
  if (value && typeof value === "object") {
    Object.values(value).forEach((entry) => collectEnvRefs(entry, found));
  }
  return found;
};

const getEnvVarValue = (items, key) =>
  items.find((entry) => entry.key === key)?.value || "";

const syncApiKeyAuthProfilesFromEnvVars = (authProfiles, envVars = []) => {
  if (!authProfiles?.getEnvVarForApiKeyProvider) return;
  const providers = listApiKeyProviders();
  const envMap = new Map(
    (envVars || []).map((entry) => [
      String(entry?.key || "").trim(),
      String(entry?.value || ""),
    ]),
  );
  for (const provider of providers) {
    const envKey = authProfiles.getEnvVarForApiKeyProvider(provider);
    if (!envKey) continue;
    const value = String(envMap.get(envKey) || "").trim();
    if (!value || value === kPlaceholderEnvValue) continue;
    authProfiles.upsertApiKeyProfileForEnvVar?.(provider, value);
  }
};

const buildPlaceholderReview = ({
  referencedEnvVars,
  envVars = [],
  systemVars = new Set(),
}) => {
  const vars = Array.from(referencedEnvVars)
    .filter((envKey) => !systemVars.has(envKey))
    .sort()
    .map((envKey) => {
      const currentValue = String(getEnvVarValue(envVars, envKey) || "").trim();
      const status =
        currentValue === kPlaceholderEnvValue
          ? "placeholder"
          : currentValue
            ? "resolved"
            : "missing";
      if (status === "resolved") return null;
      return {
        key: envKey,
        status,
      };
    })
    .filter(Boolean);
  return {
    found: vars.length > 0,
    count: vars.length,
    vars,
  };
};

const normalizeImportedConfig = ({ fs, openclawDir }) => {
  const configPaths = resolveImportedConfigPaths({ fs, openclawDir });
  for (const configPath of configPaths) {
    let cfg = null;
    try {
      cfg = JSON.parse(fs.readFileSync(configPath, "utf8"));
    } catch {
      continue;
    }
    if (!cfg || typeof cfg !== "object") continue;
    let changed = false;
    const currentToken = String(cfg?.gateway?.auth?.token || "").trim();
    const expectedTokenRef = "${OPENCLAW_GATEWAY_TOKEN}";
    if (cfg.gateway?.auth && currentToken !== expectedTokenRef) {
      cfg.gateway = {
        ...(cfg.gateway || {}),
        auth: {
          ...(cfg.gateway.auth || {}),
          token: expectedTokenRef,
        },
      };
      changed = true;
    }
    const currentWebhookToken = String(cfg?.hooks?.token || "").trim();
    const expectedWebhookTokenRef = "${WEBHOOK_TOKEN}";
    if (cfg.hooks && currentWebhookToken !== expectedWebhookTokenRef) {
      cfg.hooks = {
        ...(cfg.hooks || {}),
        token: expectedWebhookTokenRef,
      };
      changed = true;
    }
    if (
      cfg.hooks &&
      Object.prototype.hasOwnProperty.call(cfg.hooks, "transformsDir")
    ) {
      const { transformsDir, ...nextHooks } = cfg.hooks;
      void transformsDir;
      cfg.hooks = nextHooks;
      changed = true;
    }
    const configFileName = path.basename(configPath).toLowerCase();
    const channelsRoot =
      cfg.channels && typeof cfg.channels === "object"
        ? cfg.channels
        : configFileName.includes("channel")
          ? cfg
          : null;
    changed = clearImportedChannelPairingState(channelsRoot) || changed;
    if (changed) {
      writeFileAtomic(configPath, JSON.stringify(cfg, null, 2), { fsModule: fs, mode: 0o600 });
      invalidateOpenclawConfigCache(configPath);
    }
  }
  clearImportedCredentialPairings({ fs, openclawDir });
};

const getImportedConfigEnvRefs = ({ fs, openclawDir }) => {
  const refs = new Set();
  const configPaths = resolveImportedConfigPaths({ fs, openclawDir });
  for (const configPath of configPaths) {
    try {
      const raw = fs.readFileSync(configPath, "utf8");
      collectEnvRefs(JSON.parse(raw), refs);
    } catch {}
  }
  return refs;
};

const getImportedPlaceholderReview = ({
  fs,
  openclawDir,
  envVars = [],
  systemVars = new Set(),
  normalizeConfig = false,
}) => {
  if (normalizeConfig) {
    normalizeImportedConfig({ fs, openclawDir });
  }
  const referencedEnvVars = getImportedConfigEnvRefs({ fs, openclawDir });
  return buildPlaceholderReview({
    referencedEnvVars,
    envVars,
    systemVars,
  });
};

const wrapEnvReadError = (error, envFilePath) => {
  if (isConfigUnreadableError(error)) return error;
  const target = envFilePath || ".env";
  const reason = error?.message || String(error || "read failed");
  const suffix =
    error?.code && !reason.includes(String(error.code))
      ? ` (${error.code})`
      : "";
  return new EnvFileReadError(`Could not read ${target}: ${reason}${suffix}`, {
    filePath: target,
    cause: error,
  });
};

const createStrictEnvUpdater = ({
  readEnvFile,
  readEnvFileStrict = null,
  writeEnvFile,
  updateEnvFile = null,
  envFilePath = ".env",
}) => {
  const readEnvForWrite =
    typeof readEnvFileStrict === "function"
      ? readEnvFileStrict
      : readEnvFile === defaultReadEnvFile
        ? defaultReadEnvFileStrict
        : readEnvFile;

  const lockedUpdater =
    typeof updateEnvFile === "function"
      ? updateEnvFile
      : readEnvFile === defaultReadEnvFile &&
          writeEnvFile === defaultWriteEnvFile &&
          (typeof readEnvFileStrict !== "function" ||
            readEnvFileStrict === defaultReadEnvFileStrict)
        ? defaultUpdateEnvFile
        : null;

  const readStrict = () => {
    if (typeof readEnvForWrite !== "function") return [];
    let current;
    try {
      current = readEnvForWrite();
    } catch (error) {
      throw wrapEnvReadError(error, envFilePath);
    }
    if (!Array.isArray(current)) {
      throw wrapEnvReadError(
        new Error("Environment file reader returned an invalid value"),
        envFilePath,
      );
    }
    return current;
  };

  const runEnvUpdate = (mutator) => {
    if (lockedUpdater) {
      return lockedUpdater((current) => {
        if (!Array.isArray(current)) {
          throw wrapEnvReadError(
            new Error("Environment file reader returned an invalid value"),
            envFilePath,
          );
        }
        return mutator(current);
      });
    }
    const current = readStrict();
    const result = mutator(current);
    if (result === null) return current;
    const next = result ?? current;
    if (typeof writeEnvFile === "function") {
      writeEnvFile(next);
    }
    return next;
  };

  return { readStrict, runEnvUpdate };
};

// The workspace repo's commit identity, set after init and after an import's
// remote retarget. Each entry is one `git` argv.
const kAgentGitIdentityArgs = [
  ["config", "user.email", "agent@alphaclaw.md"],
  ["config", "user.name", "AlphaClaw Agent"],
];

const createOnboardingService = ({
  fs,
  constants,
  shellCmd,
  execFileCmd,
  gatewayEnv,
  readEnvFile,
  readEnvFileStrict = null,
  writeEnvFile,
  updateEnvFile = null,
  mutationLock = createAsyncMutex(),
  reloadEnv,
  resolveGithubRepoUrl,
  resolveModelProvider,
  hasCodexOauthProfile,
  authProfiles,
  ensureGatewayProxyConfig,
  getBaseUrl,
  runOnboardedBootSequence,
  resolveExecApprovalsBackend = null,
  ensureOwnedProviders = ensureOwnedProvidersDefault,
}) => {
  const { OPENCLAW_DIR, WORKSPACE_DIR, kOnboardingMarkerPath } = constants;
  const { runEnvUpdate } = createStrictEnvUpdater({
    readEnvFile,
    readEnvFileStrict,
    writeEnvFile,
    updateEnvFile,
    envFilePath: constants?.ENV_FILE_PATH,
  });

  const verifyGithubSetup = async ({
    githubRepoInput,
    githubToken,
    mode = "new",
    resolveGithubRepoUrl,
  }) => {
    const repoUrl = resolveGithubRepoUrl(githubRepoInput);
    const verification = await verifyGithubRepoForOnboarding({
      repoUrl,
      githubToken,
      mode,
    });
    if (!verification.ok) return verification;

    if (
      mode === "existing" &&
      verification.repoExists &&
      !verification.repoIsEmpty
    ) {
      const cloneResult = await cloneRepoToTemp({
        repoUrl,
        githubToken,
        shellCmd,
        execFileCmd,
      });
      if (!cloneResult.ok) {
        return { ok: false, status: 400, error: cloneResult.error };
      }
      return { ...verification, tempDir: cloneResult.tempDir };
    }

    return verification;
  };

  const completeOnboarding = async ({
    req,
    vars,
    modelKey,
    importMode = false,
    readOnlyMode = false,
    onProgress,
  }) => {
    const reportProgress = (stage) => {
      if (typeof onProgress !== "function") return;
      try {
        onProgress(stage);
      } catch {}
    };
    const validation = validateOnboardingInput({
      vars,
      modelKey,
      resolveModelProvider,
      hasCodexOauthProfile,
      readOnlyMode,
    });
    if (!validation.ok) {
      return {
        status: validation.status,
        body: { ok: false, error: validation.error },
      };
    }

    const {
      varMap,
      githubToken,
      githubRepoInput,
      selectedProvider,
      hasCodexOauth,
      readOnlyMode: validatedReadOnlyMode,
    } = validation.data;

    const hasGithubRepo = !!githubRepoInput;
    const repoUrl = hasGithubRepo ? resolveGithubRepoUrl(githubRepoInput) : "";
    const remoteUrl = repoUrl ? `https://github.com/${repoUrl}.git` : "";
    const configPath = `${OPENCLAW_DIR}/openclaw.json`;
    const existingConfigPresent =
      (importMode || validatedReadOnlyMode) &&
      fs.existsSync(configPath);
    if (validatedReadOnlyMode && !existingConfigPresent) {
      return {
        status: 400,
        body: {
          ok: false,
          error: "Read-only mode requires an existing OpenClaw config",
        },
      };
    }
    const varsToSave = await mutationLock.runExclusive(async () => {
      let computedVars = [];
      const saved = runEnvUpdate((existingEnvVars) => {
        const nextVars = existingEnvVars.map((entry) => ({ ...entry }));
        applySubmittedEnvVars(nextVars, vars);
        if (repoUrl) {
          upsertEnvVar(nextVars, "GITHUB_WORKSPACE_REPO", repoUrl);
        }
        pruneConflictingProviderAuthVars(nextVars, {
          selectedProvider,
          varMap,
        });
        if (importMode && existingConfigPresent && !validatedReadOnlyMode) {
          const systemVars =
            constants.kSystemVars instanceof Set
              ? constants.kSystemVars
              : new Set();
          const placeholderReview = getImportedPlaceholderReview({
            fs,
            openclawDir: OPENCLAW_DIR,
            envVars: nextVars,
            systemVars,
            normalizeConfig: true,
          });
          for (const placeholderVar of placeholderReview.vars) {
            upsertEnvVar(nextVars, placeholderVar.key, kPlaceholderEnvValue);
          }
        }
        computedVars = nextVars;
        return nextVars;
      });
      reloadEnv();
      return Array.isArray(saved) ? saved : computedVars;
    });

    if (repoUrl) {
      const [, repoName] = repoUrl.split("/");
      if (!validatedReadOnlyMode) reportProgress("creating_repo");
      // A read-only setup may name the repo it already has; it never creates one.
      const repoCheck = validatedReadOnlyMode
        ? await verifyGithubRepoForOnboarding({ repoUrl, githubToken, mode: "existing" })
        : await ensureGithubRepoAccessible({ repoUrl, repoName, githubToken });
      if (!repoCheck.ok) {
        return {
          status: repoCheck.status,
          body: { ok: false, error: repoCheck.error },
        };
      }
    }

    if (!validatedReadOnlyMode) {
      fs.mkdirSync(OPENCLAW_DIR, { recursive: true });
      fs.mkdirSync(WORKSPACE_DIR, { recursive: true });
      migrateManagedInternalFiles({
        fs,
        openclawDir: OPENCLAW_DIR,
      });
      syncBootstrapPromptFiles({
        fs,
        workspaceDir: WORKSPACE_DIR,
        baseUrl: getBaseUrl(req),
      });
      ensureOpenclawRuntimeArtifacts({
        fs,
        openclawDir: OPENCLAW_DIR,
      });
    }

    const hadImportedGit =
      !validatedReadOnlyMode && importMode && fs.existsSync(`${OPENCLAW_DIR}/.git`);
    if (hadImportedGit) {
      try {
        fs.rmSync(`${OPENCLAW_DIR}/.git`, { recursive: true, force: true });
      } catch {}
    }

    if (
      !validatedReadOnlyMode &&
      (hadImportedGit || !fs.existsSync(`${OPENCLAW_DIR}/.git`))
    ) {
      for (const args of [
        ["init", "-b", "main"],
        ["remote", "add", "origin", remoteUrl],
        ...kAgentGitIdentityArgs,
      ]) {
        await execFileCmd("git", args, { cwd: OPENCLAW_DIR });
      }
      console.log("[onboard] Git initialized");
    } else if (!validatedReadOnlyMode && importMode && remoteUrl) {
      // Ensure remote points to the correct URL for imported repos
      try {
        for (const args of [
          ["remote", "set-url", "origin", remoteUrl],
          ...kAgentGitIdentityArgs,
        ]) {
          await execFileCmd("git", args, { cwd: OPENCLAW_DIR });
        }
      } catch {}
    }

    if (!validatedReadOnlyMode && !fs.existsSync(`${OPENCLAW_DIR}/.gitignore`)) {
      fs.copyFileSync(
        path.join(kSetupDir, "gitignore"),
        `${OPENCLAW_DIR}/.gitignore`,
      );
    }

    reportProgress("running_openclaw_onboard");
    // #113: `openclaw onboard` rewrites openclaw.json from scratch on the
    // fresh path — snapshot externally-configured channels (signal etc.)
    // BEFORE it runs so the sanitized write below can re-add, add-only,
    // whatever the rewrite dropped.
    const preservedExternalChannels = existingConfigPresent
      ? null
      : snapshotExternalChannelConfigs({ fs, openclawDir: OPENCLAW_DIR });
    if (!validatedReadOnlyMode && !existingConfigPresent) {
      const onboardArgs = buildOnboardArgs({
        varMap,
        selectedProvider,
        hasCodexOauth,
        workspaceDir: WORKSPACE_DIR,
      });
      // Argv form (no shell): onboard args carry the gateway token and provider
      // secrets, so a shell string here is both injection (`$()` in a key) and
      // a log leak (the token printed in shellCmd's redacted echo) (H1).
      await execFileCmd("openclaw", ["onboard", ...onboardArgs], {
        env: gatewayEnv(),
        timeout: 120000,
      });
      console.log("[onboard] Onboard complete");
    } else {
      console.log(
        "[onboard] Skipped openclaw onboard (existing config present)",
      );
    }
    if (!validatedReadOnlyMode) {
      // After onboard, never before: OpenClaw (2026.10.4 and 2026.10.6) treats a
      // provider that already holds a stored credential as a replacement, saves
      // the key inactive and exits 1.
      syncApiKeyAuthProfilesFromEnvVars(authProfiles, varsToSave);
      // Also after onboard (which rewrites openclaw.json) and before models set
      // (which exits 1 for a provider OpenClaw cannot resolve): AlphaClaw's own
      // provider blocks, such as Particle's.
      ensureOwnedProviders({
        openclawDir: OPENCLAW_DIR,
        env: {
          ...process.env,
          ...Object.fromEntries(
            varsToSave.map((entry) => [entry.key, entry.value]),
          ),
        },
      });

      await execFileCmd("openclaw", ["models", "set", "--", modelKey], {
        env: gatewayEnv(),
        timeout: 30000,
      }).catch((e) => {
        console.error("[onboard] Failed to set model:", e.message);
        throw new Error(
          `Onboarding completed but failed to set model "${modelKey}"`,
        );
      });

      try {
        fs.rmSync(`${WORKSPACE_DIR}/.git`, { recursive: true, force: true });
      } catch {}

      if (!existingConfigPresent) {
        writeSanitizedOpenclawConfig({
          fs,
          openclawDir: OPENCLAW_DIR,
          varMap,
          preservedChannels: preservedExternalChannels,
        });
      } else if (importMode) {
        writeManagedImportOpenclawConfig({
          fs,
          openclawDir: OPENCLAW_DIR,
          varMap,
        });
      }
      authProfiles?.syncConfigAuthReferencesForAgent?.();
      await ensureManagedExecDefaults({
        fsModule: fs,
        openclawDir: OPENCLAW_DIR,
        resolveExecApprovalsBackend,
      });

      installGogCliSkill({ fs, openclawDir: OPENCLAW_DIR });

      installHourlyGitSyncScript({ fs, openclawDir: OPENCLAW_DIR });
      await installHourlyGitSyncCron({
        fs,
        openclawDir: OPENCLAW_DIR,
        repo: repoUrl,
      });
    }
    fs.mkdirSync(path.dirname(kOnboardingMarkerPath), { recursive: true });
    fs.writeFileSync(
      kOnboardingMarkerPath,
      JSON.stringify(
        {
          onboarded: true,
          reason: validatedReadOnlyMode
            ? "read_only_complete"
            : importMode
              ? "import_complete"
              : "onboarding_complete",
          readOnly: validatedReadOnlyMode,
          markedAt: new Date().toISOString(),
        },
        null,
        2,
      ),
    );

    if (!validatedReadOnlyMode) {
      ensureGatewayProxyConfig(getBaseUrl(req));
    }

    if (!validatedReadOnlyMode && githubToken && repoUrl) {
      reportProgress("initial_git_push");
      try {
        const commitMsg = importMode
          ? "imported existing setup via AlphaClaw"
          : "initial setup";
        // argv form — the message is a constant today, but the shell-string
        // shape is the class the guard test polices (fix wave, guard b).
        await execFileCmd("alphaclaw", ["git-sync", "-m", commitMsg], {
          timeout: 30000,
          env: {
            ...process.env,
            GITHUB_TOKEN: githubToken,
          },
        });
        console.log("[onboard] Initial state committed and pushed");
      } catch (e) {
        console.error("[onboard] Git push error:", e.message);
      }
    }

    reportProgress("starting_gateway");
    // Fire-and-forget: onboarding responds immediately; boot progress is
    // surfaced via boot-phase in the status snapshot.
    Promise.resolve(runOnboardedBootSequence()).catch((error) => {
      console.error(
        `[onboard] Boot sequence error: ${error?.message || error}`,
      );
    });
    return { status: 200, body: { ok: true } };
  };

  return { completeOnboarding, verifyGithubSetup };
};

module.exports = {
  createOnboardingService,
  createStrictEnvUpdater,
  getImportedPlaceholderReview,
  upsertEnvVar,
};
