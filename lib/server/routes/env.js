const { wrapAsync } = require("../utils/wrap-async");
const { timingSafeStringEqual } = require("../utils/timing-safe");
const { kDeploymentOnlyEnvKeys, getDeploymentEnvBaseline: readDeploymentEnvBaseline } = require("../deployment-only-env");
const { BoxLockError, getBoxLock, sendIfBoxLocked, requestBoxLockWaitMs, kBoxLockHttpMaxWaitMs } = require("../box-lock");
const { createRequestAbortSignal, getRequestAbortSignal } = require("../utils/request-abort");
const { redactSecretText } = require("../utils/redact");

const kDefaultLifecycleLockWaitMs = 10_000;
const {
  kReservedUserEnvVarKeys,
  isManagedChannelTokenKey,
  isReservedUserEnvVar,
  isVisibleInEnvars,
} = require("../utils/env-keys");
const { findUnwritableEnvValue } = require("../utils/env-file-format");
const { classifyEnvKeyReach, stateDirEnvIsEnvFile } = require("../env-key-reach");
const { createAsyncMutex } = require("../utils/async-mutex");
const {
  readEnvFile: defaultReadEnvFile,
  readEnvFileStrict: defaultReadEnvFileStrict,
  writeEnvFile: defaultWriteEnvFile,
  updateEnvFile: defaultUpdateEnvFile,
} = require("../env");

// The save changed nothing the gateway is launched with, so no restart is
// marked. The note says where each changed key is usable (env-key-reach.js).
const describeEnvSavedWithoutRestart = (keys, reachOf) => {
  const later = keys.filter((key) => reachOf(key) === "next_gateway_start");
  const never = keys.filter((key) => reachOf(key) !== "next_gateway_start");
  return [
    "Saved. AlphaClaw and scripts that read .env see the change now.",
    later.length ? `The gateway sees ${later.join(", ")} only after its next start, when OpenClaw loads its .env.` : "",
    never.length ? `The gateway's environment never gets ${never.join(", ")}.` : "",
  ]
    .filter(Boolean)
    .join(" ");
};

const kEnvKeyPattern = /^[A-Za-z0-9_]+$/;

// The write path String()-coerces, strips line breaks and trims keys, so a
// non-string key or one with interior whitespace/control characters could
// canonicalize into a different (protected) key the agent tier resolver never
// saw. Grammar is [A-Za-z0-9_], the UI's own key normalizer's output.
const isMalformedEnvKey = (key) => {
  if (key === undefined || key === null || key === "") return false;
  if (typeof key !== "string") return true;
  const trimmed = key.trim();
  return trimmed !== "" && !kEnvKeyPattern.test(trimmed);
};

const describeMalformedKey = (key) =>
  `Invalid environment variable name: ${JSON.stringify(String(key).slice(0, 64))}`;

const describeReservedKey = (key) =>
  kDeploymentOnlyEnvKeys.includes(key)
    ? `${key} is deployment-only and was not saved. Set it in the deployment environment, not Envars or .env.`
    : `${key} is reserved and was not saved.`;

const toValueMap = (vars) => new Map((vars || []).map(({ key, value }) => [key, String(value ?? "")]));

const listChangedKeys = (before, after) => {
  const changed = [];
  for (const [key, value] of after) {
    if (!before.has(key) || before.get(key) !== value) changed.push(key);
  }
  for (const key of before.keys()) {
    if (!after.has(key)) changed.push(key);
  }
  return changed.sort();
};

const registerEnvRoutes = ({
  app,
  readEnvFile,
  readEnvFileStrict = null,
  writeEnvFile,
  updateEnvFile = null,
  reloadEnv,
  kKnownVars,
  kKnownKeys,
  syncChannelConfig,
  isOnboarded,
  restartRequiredState,
  gatewayLifecycleLock = null,
  mutationLock = createAsyncMutex(),
  gatewayLaunchEnv = null,
  doSyncPromptFiles = null,
  syncApiKeyAuthProfiles = () => {},
  // Writes the models.providers blocks of AlphaClaw's provider presets whose
  // env var is now set (providers/ensure.js); never throws.
  ensureOwnedProviders = () => ({ ok: true }),
  invalidateStatusCaches = () => {},
  // ({ keys, envFileValues, gatewayEnv, resolveEnvKeyReach, stateDirEnvLinked }) → findStaleEnvProcesses result.
  // Absent (tests, non-Linux wiring): saves carry no staleProcesses field and
  // the read route answers available:false.
  scanStaleEnvProcesses = null,
  // The deployment environment recorded at boot (key presence only is read
  // here; values never leave the process).
  getDeploymentEnvBaseline = readDeploymentEnvBaseline,
  // (key) → "gateway_env" | "next_gateway_start" | "never"
  resolveEnvKeyReach = null,
  boxLockHttpMaxWaitMs = kBoxLockHttpMaxWaitMs,
  lifecycleLockWaitMs = kDefaultLifecycleLockWaitMs,
}) => {
  const readEnvForWrite =
    typeof readEnvFileStrict === "function"
      ? readEnvFileStrict
      : readEnvFile === defaultReadEnvFile
        ? defaultReadEnvFileStrict
        : readEnvFile;

  const useRealUpdateEnvFile =
    typeof updateEnvFile === "function"
      ? updateEnvFile
      : writeEnvFile === defaultWriteEnvFile &&
          readEnvFile === defaultReadEnvFile &&
          (typeof readEnvFileStrict !== "function" ||
            readEnvFileStrict === defaultReadEnvFileStrict)
        ? defaultUpdateEnvFile
        : null;

  const runEnvUpdate = (mutator) => {
    if (useRealUpdateEnvFile) {
      return useRealUpdateEnvFile(mutator);
    }
    const currentVars = readEnvForWrite();
    if (!Array.isArray(currentVars)) {
      throw new Error("Could not read .env file");
    }
    const nextVars = mutator(currentVars);
    if (nextVars !== null && nextVars !== undefined) {
      writeEnvFile(nextVars);
    }
    return nextVars;
  };

  const reachOf = (keys) => {
    if (resolveEnvKeyReach) return resolveEnvKeyReach;
    const stateDirEnvLinked = stateDirEnvIsEnvFile();
    return (key) => classifyEnvKeyReach(key, { stateDirEnvLinked });
  };
  const hiddenKnownVarKeys = new Set(
    kKnownVars
      .filter((def) => !isReservedUserEnvVar(def.key) && !isVisibleInEnvars(def))
      .map((def) => def.key),
  );
  // Sorted key=value pairs of the gateway's launch env, compared within one
  // save and never logged or returned. null when unavailable: the save then
  // counts as a gateway change.
  const readGatewayEnvSignature = () => {
    if (typeof gatewayLaunchEnv !== "function") return null;
    try {
      return JSON.stringify(Object.entries(gatewayLaunchEnv() || {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    } catch {
      return null;
    }
  };
  const isEnvRestartPending = () =>
    isOnboarded() && restartRequiredState?.hasReason?.("env_vars_changed") === true;

  const scanStale = (keys, envVars) => {
    if (typeof scanStaleEnvProcesses !== "function" || !keys.length) return null;
    try {
      let gatewayEnv = null;
      try {
        gatewayEnv = typeof gatewayLaunchEnv === "function" ? gatewayLaunchEnv() : null;
      } catch {}
      const hasCustomReach = typeof resolveEnvKeyReach === "function";
      const stateDirEnvLinked = hasCustomReach ? undefined : stateDirEnvIsEnvFile();
      const keyReach = hasCustomReach
        ? resolveEnvKeyReach
        : (key) => classifyEnvKeyReach(key, { stateDirEnvLinked });
      return scanStaleEnvProcesses({
        keys,
        envFileValues: toValueMap(envVars),
        gatewayEnv,
        resolveEnvKeyReach: keyReach,
        ...(hasCustomReach ? {} : { stateDirEnvLinked }),
      });
    } catch (error) {
      console.warn(`[alphaclaw] stale env process scan failed: ${error.message}`);
      return { available: false, reason: "scan_failed" };
    }
  };

  // One write path for PUT, PATCH, and secret-drop setEnvKey. The save is a
  // multi-step read-modify-write of .env + openclaw.json (channels remove ->
  // locked .env update -> channels add), serialized against concurrent saves,
  // channel mutations, boot, and restarts by gatewayLifecycleLock -> boxLock
  // -> mutationLock -> .env.lock; the caller holds the outer locks.
  const applyEnvWrite = async (computeOrVars) => {
    const computeNext = typeof computeOrVars === "function" ? computeOrVars : () => computeOrVars;
    const initialVars = readEnvForWrite();
    const envBefore = toValueMap(initialVars);
    const plannedEnvVars = computeNext(initialVars);
    await syncChannelConfig(plannedEnvVars, "remove");
    const gatewayEnvBefore = readGatewayEnvSignature();
    const writtenEnvVars = runEnvUpdate((freshVars) => computeNext(freshVars));
    const changed = reloadEnv();
    // A key AlphaClaw keeps to itself (ALPHACLAW_GIT_SYNC, any key the
    // gateway env filter strips) changes nothing a restart would apply.
    // The signature holds secret values, so it is compared in constant time;
    // an unreadable side (null) never matches.
    const gatewayEnvChanged =
      changed && !timingSafeStringEqual(readGatewayEnvSignature(), gatewayEnvBefore);
    // The auth-profile sync can fail closed (shared state db busy). The env
    // file IS already written at this point; aborting would 500 with
    // half-applied state. Degrade to a response warning instead.
    let authSyncWarning = null;
    try {
      syncApiKeyAuthProfiles(writtenEnvVars);
    } catch (err) {
      authSyncWarning = `Env saved, but syncing API-key auth profiles failed (${err.message}) — retry the save shortly`;
      console.warn(`[alphaclaw] ${authSyncWarning}`);
    }
    const providerWarning = ensureOwnedProviders()?.warning || null;
    if (gatewayEnvChanged && isOnboarded()) {
      restartRequiredState.markRequired?.("env_vars_changed");
    }
    const restartRequired = isEnvRestartPending();
    console.log(
      `[alphaclaw] Env vars saved (${writtenEnvVars.length} vars, changed=${changed})`,
    );
    await syncChannelConfig(writtenEnvVars, "add");
    // After the channel re-add: the prompt reads channel config from
    // openclaw.json. Prompt settings such as ALPHACLAW_GIT_WRITER_COMMAND
    // reach the agent's next session without an AlphaClaw restart.
    if (changed && isOnboarded()) {
      try {
        doSyncPromptFiles?.();
      } catch (err) {
        console.warn(`[alphaclaw] Env saved, but rewriting the bootstrap prompt failed: ${err.message}`);
      }
    }
    // Channel state just changed — the next status poll must see it, not a
    // <=5s-stale SWR value.
    invalidateStatusCaches();
    const envAfter = readEnvForWrite();
    const staleProcesses = changed ? scanStale(listChangedKeys(envBefore, toValueMap(envAfter)), envAfter) : null;
    const changedKeys = changed ? listChangedKeys(envBefore, toValueMap(writtenEnvVars)) : [];
    return {
      ok: true,
      changed,
      ...(changed ? { gatewayEnvChanged } : {}),
      restartRequired,
      ...(changed && !gatewayEnvChanged ? { note: describeEnvSavedWithoutRestart(changedKeys, reachOf()) } : {}),
      ...(authSyncWarning || providerWarning ? { warning: [authSyncWarning, providerWarning].filter(Boolean).join(" ") } : {}),
      ...(staleProcesses ? { staleProcesses } : {}),
    };
  };

  const sendOperationInProgress = (res, { reason = "" } = {}) => {
    const activeOperation = gatewayLifecycleLock?.getActiveOperation?.() || null;
    const kindLabel = reason
      ? ` (${reason})`
      : activeOperation?.kind
        ? ` (${activeOperation.kind})`
        : "";
    res.status(409).json({
      ok: false,
      code: "operation_in_progress",
      error: `Another gateway operation${kindLabel} is in progress, so AlphaClaw did not start saving Envars.`,
      hint: "Wait for it to finish, then retry.",
      activeOperation,
    });
  };

  // Bound waiting on mutationLock while holding outer locks (gatewayLifecycleLock
  // and boxLock) so a slow channel CLI cannot pin watchdog recovery or host ops.
  const acquireMutationLock = async ({ signal = null, waitMs = lifecycleLockWaitMs } = {}) => {
    if (signal?.aborted) {
      throw Object.assign(new Error("Mutation lock wait was cancelled"), {
        name: "AbortError",
        code: "mutation_lock_aborted",
      });
    }
    const immediate = mutationLock.tryAcquire?.() || null;
    if (immediate) return immediate;
    if (Number.isFinite(waitMs) && waitMs <= 0) {
      throw Object.assign(
        new Error("Another channel or environment mutation is in progress"),
        { code: "mutation_lock_timeout" },
      );
    }
    const waitController = new AbortController();
    let timedOut = false;
    const onClientAbort = () => waitController.abort();
    signal?.addEventListener?.("abort", onClientAbort, { once: true });
    let waitTimer = null;
    if (Number.isFinite(waitMs) && waitMs > 0) {
      waitTimer = setTimeout(() => {
        timedOut = true;
        waitController.abort();
      }, waitMs);
      waitTimer.unref?.();
    }
    try {
      return await mutationLock.acquire({ signal: waitController.signal });
    } catch (err) {
      if (timedOut && !signal?.aborted) {
        throw Object.assign(
          new Error("Another channel or environment mutation is in progress"),
          { code: "mutation_lock_timeout" },
        );
      }
      throw err;
    } finally {
      if (waitTimer) clearTimeout(waitTimer);
      signal?.removeEventListener?.("abort", onClientAbort);
    }
  };

  const withEnvLock = async (req, res, work) => {
    let release = null;
    let releaseMutation = null;
    let ok = false;
    const box = { hold: null };
    const { signal, cleanup } = createRequestAbortSignal(req, res);
    try {
      if (signal.aborted) return undefined;
      if (gatewayLifecycleLock) {
        if (Number.isFinite(lifecycleLockWaitMs) && lifecycleLockWaitMs <= 0) {
          release = gatewayLifecycleLock.tryAcquire?.("env_sync") || null;
          if (!release) {
            sendOperationInProgress(res);
            return undefined;
          }
        } else {
          const waitController = new AbortController();
          let lifecycleTimedOut = false;
          const onClientAbort = () => waitController.abort();
          signal.addEventListener("abort", onClientAbort, { once: true });
          let waitTimer = null;
          if (Number.isFinite(lifecycleLockWaitMs) && lifecycleLockWaitMs > 0) {
            waitTimer = setTimeout(() => {
              lifecycleTimedOut = true;
              waitController.abort();
            }, lifecycleLockWaitMs);
            waitTimer.unref?.();
          }
          try {
            release = await gatewayLifecycleLock.acquire("env_sync", {
              signal: waitController.signal,
            });
          } catch (err) {
            if (lifecycleTimedOut && !signal.aborted) {
              sendOperationInProgress(res);
              return undefined;
            }
            throw err;
          } finally {
            if (waitTimer) clearTimeout(waitTimer);
            signal.removeEventListener("abort", onClientAbort);
          }
        }
      }
      if (signal.aborted) return undefined;
      // Take the operator box lock BEFORE reading .env so a queued PUT/PATCH
      // always merges against the state written by the previous lock holder.
      const boxLock = getBoxLock();
      if (boxLock.enabled) {
        box.hold = await boxLock.acquire({
          step: "envars-write",
          by: "api:env",
          waitMs: requestBoxLockWaitMs(req),
          maxWaitMs: boxLockHttpMaxWaitMs,
          signal,
        });
      }
      if (signal.aborted) {
        throw new BoxLockError(
          "box_lock_aborted",
          "The wait for the box lock was cancelled before saving Envars started.",
          { step: "envars-write" },
        );
      }
      releaseMutation = await acquireMutationLock({ signal, waitMs: lifecycleLockWaitMs });
      if (signal.aborted) return undefined;
      if (release && typeof release.isValid === "function" && !release.isValid()) {
        sendOperationInProgress(res);
        return undefined;
      }
      const result = await work(box, signal);
      ok = true;
      return result;
    } catch (err) {
      if (
        err?.code === "lifecycle_lock_aborted" ||
        err?.code === "box_lock_aborted" ||
        err?.code === "mutation_lock_aborted"
      ) {
        return undefined;
      }
      if (err?.code === "mutation_lock_timeout" && !signal.aborted) {
        box.hold?.release(1);
        box.hold = null;
        release?.();
        release = null;
        sendOperationInProgress(res, { reason: "channel or environment mutation" });
        return undefined;
      }
      if (signal.aborted) {
        console.warn(
          `[alphaclaw] Env save failed after client disconnect: ${redactSecretText(err?.message || String(err))}`,
        );
        return undefined;
      }
      if (sendIfBoxLocked(res, err)) return undefined;
      if (res.headersSent || res.writableEnded || res.destroyed) return undefined;
      // Express 4 does not forward async rejections; an fs failure in
      // writeEnvFile (ENOSPC/EACCES) must become a 500, not a process crash.
      res.status(500).json({ ok: false, error: err.message });
      return undefined;
    } finally {
      cleanup();
      releaseMutation?.();
      box.hold?.release(ok && res.statusCode < 400 ? 0 : 1);
      release?.();
    }
  };

  app.get("/api/env", (req, res) => {
    const fileVars = readEnvFile();
    const merged = [];

    for (const def of kKnownVars) {
      if (isReservedUserEnvVar(def.key)) continue;
      if (!isVisibleInEnvars(def)) continue;
      const fileEntry = fileVars.find((v) => v.key === def.key);
      const value = fileEntry?.value || "";
      // A key the deployment platform sets stays live when its .env line is
      // cleared (a reload falls back to it, as a boot does), so it must not
      // read as unset. Its value is never sent.
      const fromDeployment = !value && !!getDeploymentEnvBaseline()?.[def.key];
      merged.push({
        key: def.key,
        value,
        label: def.label,
        group: def.group,
        hint: def.hint,
        features: def.features,
        source: value ? "env_file" : fromDeployment ? "deployment" : "unset",
        editable: true,
      });
    }

    for (const v of fileVars) {
      if (
        kKnownKeys.has(v.key) ||
        isReservedUserEnvVar(v.key) ||
        isManagedChannelTokenKey(v.key)
      ) {
        continue;
      }
      merged.push({
        key: v.key,
        value: v.value,
        label: v.key,
        group: "custom",
        hint: "",
        source: "env_file",
        editable: true,
      });
    }

    res.json({
      vars: merged,
      reservedKeys: kReservedUserEnvVarKeys,
      deploymentOnlyKeys: kDeploymentOnlyEnvKeys,
      restartRequired: isEnvRestartPending(),
    });
  });

  // Full replacement of the editable set. Reserved keys in the body are
  // skipped with a per-key warning; the rest of the write goes through. A
  // body whose every key is reserved writes nothing (it would otherwise read
  // as "delete every editable key").
  app.put("/api/env", wrapAsync(async (req, res) => {
    const { vars } = req.body || {};
    if (!Array.isArray(vars)) {
      return res.status(400).json({ ok: false, error: "Missing vars array" });
    }
    const malformed = vars.find((v) => v && isMalformedEnvKey(v.key));
    if (malformed) {
      return res.status(400).json({ ok: false, error: describeMalformedKey(malformed.key) });
    }
    const submittedKeys = vars.map((v) => String(v?.key || "").trim()).filter(Boolean);
    const skippedKeys = Array.from(new Set(submittedKeys.filter((key) => isReservedUserEnvVar(key))));
    const skipped = skippedKeys.map((key) => ({ key, warning: describeReservedKey(key) }));
    if (skipped.length) {
      console.warn(`[alphaclaw] Env save skipped reserved keys: ${skippedKeys.join(", ")}`);
    }
    if (submittedKeys.length && submittedKeys.every((key) => isReservedUserEnvVar(key))) {
      return res.json({ ok: true, changed: false, restartRequired: isEnvRestartPending(), skipped });
    }
    return withEnvLock(req, res, async () => {
      const currentVars = readEnvForWrite();
      const submittedVars = vars.filter((v) => !isReservedUserEnvVar(v.key) && !isManagedChannelTokenKey(v.key));
      const unwritable = findUnwritableEnvValue(submittedVars, currentVars);
      if (unwritable) {
        return res.status(400).json({ ok: false, code: unwritable.code, key: unwritable.key, error: unwritable.error });
      }
      const computeNextEnvVars = (freshVars) => [
        ...submittedVars,
        ...freshVars.filter((v) => hiddenKnownVarKeys.has(v.key)),
        ...freshVars.filter((v) => isManagedChannelTokenKey(v.key)),
        ...freshVars.filter((v) => isReservedUserEnvVar(v.key)),
      ];
      const body = await applyEnvWrite(computeNextEnvVars);
      return res.json({ ...body, ...(skipped.length ? { skipped } : {}) });
    });
  }));

  const validatePatchEntry = (entry) => {
    const { key: rawKey, value, delete: deleteKey } = entry || {};
    if (typeof rawKey !== "string" || !rawKey.trim()) {
      return { ok: false, error: "Missing key" };
    }
    if (isMalformedEnvKey(rawKey)) {
      return { ok: false, error: describeMalformedKey(rawKey) };
    }
    const isDelete = deleteKey === true;
    if (isDelete === (value !== undefined)) {
      return {
        ok: false,
        error: 'Send either "value" (a string) to set the key or "delete": true to remove it',
      };
    }
    if (!isDelete && typeof value !== "string") {
      return { ok: false, error: '"value" must be a string' };
    }
    const key = rawKey.trim();
    if (isReservedUserEnvVar(key)) {
      return { ok: false, error: describeReservedKey(key) };
    }
    if (isManagedChannelTokenKey(key)) {
      return { ok: false, error: `${key} is managed from Channels and was not saved.` };
    }
    if (hiddenKnownVarKeys.has(key)) {
      return { ok: false, error: `${key} is managed by AlphaClaw and was not saved.` };
    }
    return { ok: true, key, isDelete, ...(isDelete ? {} : { value }) };
  };

  // Single key: {"key":"K","value":"v"} or {"key":"K","delete":true}.
  // Batch delta: {"changes":[{"key":"K","value":"v"},{"key":"OLD","delete":true}]}.
  // Every other key in .env is left untouched so concurrent additions survive.
  app.patch("/api/env", wrapAsync(async (req, res) => {
    const body = req.body || {};
    const isBatch = Object.prototype.hasOwnProperty.call(body, "changes");
    let validatedEntries = [];
    if (isBatch) {
      if (!Array.isArray(body.changes)) {
        return res.status(400).json({ ok: false, error: '"changes" must be an array' });
      }
      if (body.changes.length === 0) {
        return res.json({ ok: true, changed: false, restartRequired: isEnvRestartPending() });
      }
      for (const entry of body.changes) {
        const checked = validatePatchEntry(entry);
        if (!checked.ok) {
          return res.status(400).json({ ok: false, error: checked.error });
        }
        validatedEntries.push(checked);
      }
    } else {
      const checked = validatePatchEntry(body);
      if (!checked.ok) {
        return res.status(400).json({ ok: false, error: checked.error });
      }
      validatedEntries = [checked];
    }

    const changesByKey = new Map();
    for (const entry of validatedEntries) {
      changesByKey.set(entry.key, entry);
    }

    return withEnvLock(req, res, async () => {
      const currentVars = readEnvForWrite();
      const toSet = [];
      for (const entry of changesByKey.values()) {
        if (!entry.isDelete) toSet.push({ key: entry.key, value: entry.value });
      }
      if (toSet.length) {
        const unwritable = findUnwritableEnvValue(toSet, currentVars);
        if (unwritable) {
          return res.status(400).json({ ok: false, code: unwritable.code, key: unwritable.key, error: unwritable.error });
        }
      }
      const computeNextEnvVars = (freshVars) => {
        const next = freshVars.filter((entry) => !changesByKey.has(entry.key));
        for (const change of changesByKey.values()) {
          if (!change.isDelete) {
            next.push({ key: change.key, value: change.value });
          }
        }
        return next;
      };
      const currentKeys = new Set(currentVars.map((entry) => entry.key));
      const nextEnvVars = computeNextEnvVars(currentVars);
      let anyPresentDeleted = false;
      let anyAdded = false;
      for (const change of changesByKey.values()) {
        if (change.isDelete) {
          if (currentKeys.has(change.key)) anyPresentDeleted = true;
        } else if (!currentKeys.has(change.key)) {
          anyAdded = true;
        }
      }
      if (
        !anyPresentDeleted &&
        !anyAdded &&
        listChangedKeys(toValueMap(currentVars), toValueMap(nextEnvVars)).length === 0
      ) {
        return res.json({ ok: true, changed: false, restartRequired: isEnvRestartPending() });
      }
      return res.json(await applyEnvWrite(computeNextEnvVars));
    });
  }));

  // Which running processes (this server's uid) hold a value for an .env key
  // that differs from the file: key names, pids and command names only.
  app.get("/api/env/stale-processes", (req, res) => {
    const requested = String(req.query?.keys || "")
      .split(",")
      .map((key) => key.trim())
      .filter(Boolean);
    const invalid = requested.find((key) => !kEnvKeyPattern.test(key));
    if (invalid) {
      return res.status(400).json({ ok: false, error: describeMalformedKey(invalid) });
    }
    const envVars = readEnvFile();
    const keys = requested.length ? Array.from(new Set(requested)) : envVars.map((entry) => entry.key);
    const result = scanStale(keys, envVars) || { available: false, reason: "unsupported" };
    return res.json({ ok: true, ...result });
  });

  // The secret drop's .env write (secret-drop/apply.js): PATCH's set path,
  // for a caller that already holds the lifecycle lock. Throws on failure.
  const setEnvKey = async (req, key, value) => {
    const box = { hold: null };
    const signal = getRequestAbortSignal();
    let releaseMutation = null;
    let ok = false;
    try {
      const boxLock = getBoxLock();
      if (boxLock.enabled) {
        box.hold = await boxLock.acquire({
          step: "envars-write",
          by: "api:env",
          waitMs: requestBoxLockWaitMs(req),
          maxWaitMs: boxLockHttpMaxWaitMs,
          signal,
        });
      }
      if (signal?.aborted) {
        throw new BoxLockError(
          "box_lock_aborted",
          "The wait for the box lock was cancelled before saving Envars started.",
          { step: "envars-write" },
        );
      }
      releaseMutation = await acquireMutationLock({ signal, waitMs: lifecycleLockWaitMs });
      if (signal?.aborted) {
        throw Object.assign(new Error("Mutation lock wait was cancelled"), {
          name: "AbortError",
          code: "mutation_lock_aborted",
        });
      }
      const currentVars = readEnvForWrite();
      const unwritable = findUnwritableEnvValue([{ key, value }], currentVars);
      if (unwritable) throw new Error(unwritable.error);
      const computeNextEnvVars = (freshVars) => [
        ...freshVars.filter((entry) => entry.key !== key),
        { key, value },
      ];
      const result = await applyEnvWrite(computeNextEnvVars);
      ok = true;
      return result;
    } finally {
      releaseMutation?.();
      box.hold?.release(ok ? 0 : 1);
    }
  };

  return { isEnvRestartPending, setEnvKey };
};

module.exports = {
  registerEnvRoutes,
  describeEnvSavedWithoutRestart,
};
