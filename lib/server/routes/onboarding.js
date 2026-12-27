const {
  createOnboardingService,
  createStrictEnvUpdater,
  getImportedPlaceholderReview,
  upsertEnvVar,
} = require("../onboarding");
const path = require("path");
const { scanWorkspace } = require("../onboarding/import/import-scanner");
const {
  detectSecrets,
  extractPreFillValues,
} = require("../onboarding/import/secret-detector");
const {
  promoteCloneToTarget,
  alignHookTransforms,
  applySecretExtraction,
  canonicalizeConfigEnvRefs,
  isValidTempDir,
} = require("../onboarding/import/import-applier");
const { cleanupTempClone } = require("../onboarding/github");
const { partitionReservedEnvVars } = require("../onboarding/reserved-env");
const { wrapAsync } = require("../utils/wrap-async");
const { sendIfConfigUnreadable } = require("../utils/config-unreadable");
const { createAsyncMutex } = require("../utils/async-mutex");

const sanitizeOnboardingError = (error) => {
  const raw = [error?.stderr, error?.stdout, error?.message]
    .filter((value) => typeof value === "string" && value.trim())
    .join("\n");
  const redacted = String(raw || "Onboarding failed")
    .replace(/sk-[^\s"]+/g, "***")
    .replace(/ghp_[^\s"]+/g, "***")
    .replace(/github_pat_[^\s"]+/g, "***")
    .replace(/(?:token|api[_-]?key)["'\s:=]+[^\s"']+/gi, (match) =>
      match.replace(/[^\s"':=]+$/g, "***"),
    );
  const lower = redacted.toLowerCase();
  if (
    lower.includes("heap out of memory") ||
    lower.includes("allocation failed") ||
    lower.includes("fatal error: ineffective mark-compacts")
  ) {
    return "Onboarding ran out of memory. Please retry, and if it persists increase instance memory.";
  }
  if (
    lower.includes("permission denied") ||
    lower.includes("denied to") ||
    lower.includes("permission to") ||
    lower.includes("insufficient") ||
    lower.includes("not accessible by integration") ||
    lower.includes("could not read from remote repository") ||
    lower.includes("repository not found")
  ) {
    return "GitHub access failed. Verify your token permissions and workspace repo, then try again.";
  }
  if (
    lower.includes("already exists") &&
    (lower.includes("repo") || lower.includes("repository"))
  ) {
    return "Repository setup failed because the target repo already exists or is unavailable.";
  }
  if (
    lower.includes("invalid api key") ||
    lower.includes("invalid_api_key") ||
    lower.includes("unauthorized") ||
    lower.includes("authentication failed") ||
    lower.includes("invalid token")
  ) {
    return "Model provider authentication failed. Check your API key/token and try again.";
  }
  if (
    lower.includes("etimedout") ||
    lower.includes("econnreset") ||
    lower.includes("enotfound") ||
    lower.includes("network") ||
    lower.includes("timed out")
  ) {
    return "Network error during onboarding. Please retry in a minute.";
  }
  if (lower.includes("command failed: openclaw onboard")) {
    return "Onboarding command failed. Please verify credentials and try again.";
  }
  return redacted.slice(0, 300);
};

const registerOnboardingRoutes = ({
  app,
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
  ensureOwnedProviders = undefined,
}) => {
  const kOnboardingProgressMessages = {
    creating_repo: "Creating repo...",
    running_openclaw_onboard: "Running openclaw onboard...",
    initial_git_push: "Initial git commit/push...",
    starting_gateway: "Starting gateway...",
  };
  const kOnboardingInProgressBody = Object.freeze({
    ok: false,
    code: "onboarding_in_progress",
    error: "Setup is already in progress",
  });
  const onboardingAdmissionLock = createAsyncMutex();
  let onboardingProgress = {
    active: false,
    stage: "idle",
    message: "",
    updatedAt: null,
  };
  const setOnboardingProgress = (stage, { active = true } = {}) => {
    const normalizedStage = String(stage || "").trim();
    onboardingProgress = {
      active,
      stage: normalizedStage,
      message: kOnboardingProgressMessages[normalizedStage] || "",
      updatedAt: new Date().toISOString(),
    };
  };

  // Keep mutating onboarding routes marker-gated so in-progress imports
  // can promote files before the final completion marker is written.
  const hasExplicitOnboardingMarker = () =>
    fs.existsSync(constants.kOnboardingMarkerPath);

  const { runEnvUpdate } = createStrictEnvUpdater({
    readEnvFile,
    readEnvFileStrict,
    writeEnvFile,
    updateEnvFile,
    envFilePath: constants?.ENV_FILE_PATH,
  });

  const onboardingService = createOnboardingService({
    fs,
    constants,
    shellCmd,
    execFileCmd,
    gatewayEnv,
    readEnvFile,
    readEnvFileStrict,
    writeEnvFile,
    updateEnvFile,
    mutationLock,
    reloadEnv,
    resolveGithubRepoUrl,
    resolveModelProvider,
    hasCodexOauthProfile,
    authProfiles,
    ensureGatewayProxyConfig,
    getBaseUrl,
    runOnboardedBootSequence,
    resolveExecApprovalsBackend,
    ensureOwnedProviders,
  });

  const kEnvVarNamePattern = /^[A-Z_][A-Z0-9_]*$/;
  const validateApprovedSecrets = ({ approvedSecrets = [], scannedSecrets = [] }) => {
    if (!Array.isArray(approvedSecrets)) return { ok: true, secrets: [] };
    const scannedByFingerprint = new Map(
      scannedSecrets.map((secret) => [
        [
          String(secret?.configPath || ""),
          String(secret?.file || ""),
          String(secret?.value || ""),
        ].join("\u0000"),
        secret,
      ]),
    );
    const secrets = [];
    for (const approvedSecret of approvedSecrets) {
      const fingerprint = [
        String(approvedSecret?.configPath || ""),
        String(approvedSecret?.file || ""),
        String(approvedSecret?.value || ""),
      ].join("\u0000");
      const scannedSecret = scannedByFingerprint.get(fingerprint);
      const envVarName = String(approvedSecret?.suggestedEnvVar || "").trim();
      if (!scannedSecret || !envVarName || !kEnvVarNamePattern.test(envVarName)) {
        return {
          ok: false,
          error: "Invalid approved secrets payload",
        };
      }
      secrets.push({
        ...scannedSecret,
        suggestedEnvVar: envVarName,
      });
    }
    return { ok: true, secrets };
  };

  app.get("/api/onboard/status", (req, res) => {
    res.json({ onboarded: hasExplicitOnboardingMarker() });
  });

  app.get("/api/onboard/progress", (req, res) => {
    res.json(onboardingProgress);
  });

  app.post("/api/onboard", wrapAsync(async (req, res) => {
    const releaseOnboarding = onboardingAdmissionLock.tryAcquire();
    if (!releaseOnboarding) {
      return res.status(409).json(kOnboardingInProgressBody);
    }

    let progressStarted = false;
    try {
      if (hasExplicitOnboardingMarker()) {
        return res.json({ ok: false, error: "Already onboarded" });
      }
      setOnboardingProgress("creating_repo");
      progressStarted = true;
      const { vars, modelKey, importMode, readOnlyMode } = req.body || {};
      const result = await onboardingService.completeOnboarding({
        req,
        vars,
        modelKey,
        importMode: !!importMode,
        readOnlyMode: !!readOnlyMode,
        onProgress: (stage) => setOnboardingProgress(stage),
      });
      setOnboardingProgress(
        result.body?.ok ? "starting_gateway" : "failed",
        { active: false },
      );
      res.status(result.status).json(result.body);
    } catch (err) {
      console.error("[onboard] Error:", err);
      if (progressStarted) {
        setOnboardingProgress("failed", { active: false });
      }
      if (sendIfConfigUnreadable(res, err)) return;
      res.status(500).json({ ok: false, error: sanitizeOnboardingError(err) });
    } finally {
      releaseOnboarding();
    }
  }));

  app.post("/api/onboard/github/verify", wrapAsync(async (req, res) => {
    if (hasExplicitOnboardingMarker()) {
      return res.json({ ok: false, error: "Already onboarded" });
    }

    try {
      const githubRepoInput = String(req.body?.repo || "").trim();
      const githubToken = String(req.body?.token || "").trim();
      const mode = String(req.body?.mode || "new").trim();
      if (!githubRepoInput || !githubToken) {
        return res.status(400).json({
          ok: false,
          error: "GitHub token and workspace repo are required",
        });
      }

      const result = await onboardingService.verifyGithubSetup({
        githubRepoInput,
        githubToken,
        mode,
        resolveGithubRepoUrl,
      });
      if (!result.ok) {
        return res
          .status(result.status || 400)
          .json({ ok: false, error: result.error });
      }
      return res.json({
        ok: true,
        repoExists: result.repoExists || false,
        repoIsEmpty: result.repoIsEmpty || false,
        tempDir: result.tempDir || null,
      });
    } catch (err) {
      console.error("[onboard] GitHub verify error:", err);
      return res
        .status(500)
        .json({ ok: false, error: sanitizeOnboardingError(err) });
    }
  }));
  app.post("/api/onboard/import/scan", wrapAsync(async (req, res) => {
    if (hasExplicitOnboardingMarker()) {
      return res.json({ ok: false, error: "Already onboarded" });
    }

    try {
      const tempDir = String(req.body?.tempDir || "").trim();
      if (!tempDir || !isValidTempDir(tempDir)) {
        return res
          .status(400)
          .json({ ok: false, error: "Invalid temp directory" });
      }
      if (!fs.existsSync(tempDir)) {
        return res
          .status(400)
          .json({ ok: false, error: "Temp directory not found" });
      }

      const scan = scanWorkspace({ fs, baseDir: tempDir });
      if (!scan.sourceLayout?.supported) {
        cleanupTempClone(tempDir);
        return res.status(400).json({
          ok: false,
          error: scan.sourceLayout?.error || "Unsupported import source layout",
        });
      }

      const secrets = detectSecrets({
        fs,
        baseDir: tempDir,
        configFiles: scan.gatewayConfig.files,
        envFiles: scan.envFiles.files,
      });
      const preFill = extractPreFillValues({
        fs,
        baseDir: tempDir,
        configFiles: scan.gatewayConfig.files,
      });

      return res.json({ ok: true, ...scan, secrets, preFill });
    } catch (err) {
      console.error("[onboard] Import scan error:", err);
      return res
        .status(500)
        .json({ ok: false, error: sanitizeOnboardingError(err) });
    }
  }));

  app.post("/api/onboard/import/apply", wrapAsync(async (req, res) => {
    const releaseOnboarding = onboardingAdmissionLock.tryAcquire();
    if (!releaseOnboarding) {
      return res.status(409).json(kOnboardingInProgressBody);
    }

    try {
      if (hasExplicitOnboardingMarker()) {
        return res.json({ ok: false, error: "Already onboarded" });
      }
      const tempDir = String(req.body?.tempDir || "").trim();
      const approvedSecrets = Array.isArray(req.body?.approvedSecrets)
        ? req.body.approvedSecrets
        : [];
      const skipSecretExtraction = !!req.body?.skipSecretExtraction;
      const githubToken = String(req.body?.githubToken || "").trim();
      const githubRepoInput = String(req.body?.githubRepo || "").trim();

      if (!tempDir || !isValidTempDir(tempDir)) {
        return res
          .status(400)
          .json({ ok: false, error: "Invalid temp directory" });
      }
      if (!fs.existsSync(tempDir)) {
        return res
          .status(400)
          .json({ ok: false, error: "Temp directory not found" });
      }

      const scan = scanWorkspace({ fs, baseDir: tempDir });
      if (!scan.sourceLayout?.supported) {
        cleanupTempClone(tempDir);
        return res.status(400).json({
          ok: false,
          error: scan.sourceLayout?.error || "Unsupported import source layout",
        });
      }

      let envVars = [];
      const scannedSecrets = detectSecrets({
        fs,
        baseDir: tempDir,
        configFiles: scan.gatewayConfig.files,
        envFiles: scan.envFiles.files,
      });
      const approvedSecretValidation = validateApprovedSecrets({
        approvedSecrets,
        scannedSecrets,
      });
      if (!approvedSecretValidation.ok) {
        return res.status(400).json({
          ok: false,
          error: approvedSecretValidation.error,
        });
      }
      let preFill;
      let canonicalization;
      let transformAlignment;
      let skippedReservedKeys = [];
      let promoteFailure = null;

      const merged = await mutationLock.runExclusive(() => {
        let computedVars = [];
        let shouldReload = false;
        const saved = runEnvUpdate((existing) => {
          if (!skipSecretExtraction && approvedSecrets.length > 0) {
            const extraction = applySecretExtraction({
              fs,
              baseDir: tempDir,
              approvedSecrets: approvedSecretValidation.secrets,
            });
            envVars = extraction.envVars;
          }
          canonicalization = canonicalizeConfigEnvRefs({
            fs,
            baseDir: tempDir,
            configFiles: scan.gatewayConfig.files,
            envVars,
          });
          envVars = canonicalization.envVars;

          const configFiles = Array.isArray(scan.gatewayConfig?.files)
            ? scan.gatewayConfig.files
            : ["openclaw.json"].filter((f) => fs.existsSync(path.join(tempDir, f)));
          transformAlignment = alignHookTransforms({
            fs,
            baseDir: tempDir,
            configFiles,
          });

          preFill = extractPreFillValues({
            fs,
            baseDir: tempDir,
            configFiles,
          });

          const partitioned = partitionReservedEnvVars(envVars, constants.kSystemVars);
          skippedReservedKeys = partitioned.skippedReservedKeys;
          envVars = partitioned.accepted;

          const promoteTargetDir =
            scan.sourceLayout.kind === "workspace-only"
              ? constants.WORKSPACE_DIR
              : constants.OPENCLAW_DIR;
          const promoteResult = promoteCloneToTarget({
            fs,
            tempDir,
            targetDir: promoteTargetDir,
            sourceSubdir: scan.sourceLayout.promoteSourceSubdir || "",
            cleanupBootstrap: scan.sourceLayout.kind === "full-openclaw-root",
          });
          if (!promoteResult.ok) {
            promoteFailure = promoteResult.error;
            computedVars = existing;
            return null;
          }

          if (skippedReservedKeys.length > 0) {
            console.warn(
              `[onboard] import skipped ${skippedReservedKeys.length} reserved env key(s): ${skippedReservedKeys.join(", ")}`,
            );
          }

          const hasEnvUpdates = Boolean(
            githubToken || githubRepoInput || envVars.length > 0,
          );
          if (!hasEnvUpdates) {
            computedVars = existing;
            return null;
          }

          const next = existing.map((entry) => ({ ...entry }));
          if (githubToken) {
            upsertEnvVar(next, "GITHUB_TOKEN", githubToken);
          }
          if (githubRepoInput) {
            upsertEnvVar(
              next,
              "GITHUB_WORKSPACE_REPO",
              resolveGithubRepoUrl(githubRepoInput),
            );
          }
          for (const newVar of envVars) {
            upsertEnvVar(next, newVar.key, newVar.value);
          }
          computedVars = next;
          shouldReload = true;
          return next;
        });
        if (shouldReload) {
          reloadEnv();
        }
        return Array.isArray(saved) ? saved : computedVars;
      });

      if (promoteFailure) {
        return res.status(500).json({ ok: false, error: promoteFailure });
      }
      const systemVars =
        constants.kSystemVars instanceof Set ? constants.kSystemVars : new Set();
      const placeholderReview = getImportedPlaceholderReview({
        fs,
        openclawDir: constants.OPENCLAW_DIR,
        envVars: merged,
        systemVars,
        normalizeConfig: true,
      });

      return res.json({
        ok: true,
        preFill,
        placeholderReview,
        sourceLayout: scan.sourceLayout,
        envVarsImported: envVars.length,
        skippedReservedKeys,
        canonicalizedEnvRefs: canonicalization.rewrittenRefs,
        transformsAligned: transformAlignment.alignedCount,
      });
    } catch (err) {
      console.error("[onboard] Import apply error:", err);
      if (sendIfConfigUnreadable(res, err)) return;
      cleanupTempClone(req.body?.tempDir);
      return res
        .status(500)
        .json({ ok: false, error: sanitizeOnboardingError(err) });
    } finally {
      releaseOnboarding();
    }
  }));
};

module.exports = { registerOnboardingRoutes };
