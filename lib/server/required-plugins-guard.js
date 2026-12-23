// The required-plugins hold (ALPHACLAW_REQUIRED_PLUGINS; pure parts in
// required-plugins.js; design: docs/designs/required-plugins.md).
//
//   launch (any path) -> prepareGatewayLaunch -> launchGate()
//       held, or a certain miss before launch -> refused (launch_aborted
//       {required_plugins}); no gateway starts
//   gateway logs "server listening (N plugins: ...)" -> onListening()
//       a required id not loaded -> hold, stop the gateway (expected exit)
//   every 60 s on a running gateway -> plugins.list; missing twice 30 s apart
//       -> hold and stop; no answer -> unverified (webhooks refused)
//   while held, every 60 s: inputs changed, or 30 min then 2 h after the hold
//       -> static check -> probe boot with channels off -> loaded: clear the
//       hold and relaunch; a person's Retry runs the same steps at once
//
// Webhooks (/hooks, /webhook) pass only while the serving gateway's verdict is
// verified. A person (never the agent) may run without the plugins until the
// next gateway restart.
const fs = require("fs");
const path = require("path");
const { kGatewayRestartReadyTimeoutMs } = require("./constants");
const {
  kRequiredPluginsEnvKey,
  kRequiredPlugins,
  isRequiredPluginsConfigured,
  normalizePluginId,
  getAllowlistedPluginIds,
  staticPreflight,
  parseListeningLine,
  kAnyRequiredPlugin,
  judgeLoadedIds,
  judgePluginsList,
  findUnhealthyAllowlistedPlugins,
  computeInputHash,
  describeMissing,
} = require("./required-plugins");

const kTickMs = 60 * 1000;
const kRunningConfirmMs = 30 * 1000;
const kInputRetryMinGapMs = 5 * 60 * 1000;
const kAutoRetryDelaysMs = Object.freeze([30 * 60 * 1000, 2 * 60 * 60 * 1000]);
const kUnverifiedNoticeMs = 5 * 60 * 1000;
const kPluginsListTimeoutMs = 10 * 1000;
const kHoldFileVersion = 1;
const kDocAnchor = "docs/designs/required-plugins.md#hold";
// Hold reasons a probe's listening line can see. Any other plugins.list state
// (a loaded plugin whose service failed, say) the line cannot rule out.
const kLineVisibleStates = new Set(["missing", "not_loaded", "absent", "malformed_id"]);

const createRequiredPluginsGuard = ({
  list = kRequiredPlugins,
  readConfig = () => null,
  baseDir = process.cwd(),
  holdFilePath,
  readOpenclawVersion = () => "",
  requestGateway = null,
  isGatewayServing = async () => false,
  isGatewayReady = null,
  getGatewayGeneration = () => null,
  getGatewayBootStartedAt = null,
  startupGraceMs = kGatewayRestartReadyTimeoutMs,
  stopGatewayForHold = async () => {},
  runProbe = async () => ({ ok: false, reason: "unavailable" }),
  relaunch = async () => {},
  notify = null,
  fsImpl = fs,
  now = () => Date.now(),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  logger = console,
  getUid = () => (typeof process.getuid === "function" ? process.getuid() : null),
} = {}) => {
  const configured = isRequiredPluginsConfigured(list);
  const effectiveStartupGraceMs =
    Number.isFinite(startupGraceMs) && startupGraceMs >= 0
      ? startupGraceMs
      : kGatewayRestartReadyTimeoutMs;
  const state = {
    hold: null,
    verdict: { generation: null, state: "pending", at: null },
    listenedGeneration: null,
    override: null,
    probation: null,
    pendingMissing: null,
    unverifiedSince: null,
    unverifiedNoticeSent: false,
    notifiedAllowlistIssues: null,
    blockedHooks: { generation: null, ids: new Map() },
    attempt: null,
    stopping: null,
    lastAttempt: null,
    timer: null,
    stopped: false,
  };
  const iso = (ms) => (ms == null ? null : new Date(ms).toISOString());
  const log = (line) => logger.log?.("[required-plugins] " + line);
  const warn = (line) => logger.warn?.("[required-plugins] " + line);
  const sendNotice = (message, id) => {
    if (typeof notify !== "function") return;
    Promise.resolve()
      .then(() => notify(message, { eventType: "required_plugins", id }))
      .catch((err) => warn("notice failed: " + String(err?.message || err)));
  };
  const inputHash = () => {
    try {
      return computeInputHash({ cfg: readConfig(), list, openclawVersion: readOpenclawVersion(), fsImpl, baseDir });
    } catch (err) {
      return "unreadable:" + String(err?.message || err).slice(0, 80);
    }
  };
  const listKey = JSON.stringify(list);

  // getStatus serves /health and the UI's polling; the tree hash behind it
  // reads plugin files, so one result serves every caller for 15 s.
  let inputsChangedCache = null;
  const readInputsChanged = () => {
    const cached = inputsChangedCache;
    if (cached && cached.holdHash === state.hold.inputHash && now() - cached.at < 15_000) return cached.value;
    const value = inputHash() !== state.hold.inputHash;
    inputsChangedCache = { at: now(), holdHash: state.hold.inputHash, value };
    return value;
  };

  // Only the id and typed state or reason ever reach the hold file, notices
  // and status: a plugin's own error text can carry a credential.
  const typedMissing = (rows) =>
    rows.slice(0, 20).map((row) => ({
      id: String(row?.id || "").slice(0, 128),
      state: String(row?.state || "missing").slice(0, 40),
      ...(row?.reason ? { reason: String(row.reason).slice(0, 40) } : {}),
    }));

  // A hold whose plugin loaded but was not active (a failed service) puts the
  // relaunch that clears it on probation. The flag stays on the hold, so a
  // failed retry rewriting its rows to line-visible states cannot drop it.
  const needsProbation = (rows) => rows.some((row) => !kLineVisibleStates.has(row.state));

  const describeHold = (hold) => {
    const malformed = hold.missing.filter((row) => row.reason === "malformed_id" || row.state === "malformed_id");
    const lines = ["Required plugin not loaded: " + describeMissing(hold.missing) + "."];
    if (malformed.length) {
      lines.push(kRequiredPluginsEnvKey + " has an entry that is not a plugin id (" + malformed.map((row) => row.id).join(", ") + "). Fix it in the deployment env and redeploy, or use Run without it.");
    }
    return lines.join(" ");
  };

  // A relaunch on probation keeps its hold in the file (marked relaunched)
  // until plugins.list confirms it, so an AlphaClaw restart in between still
  // waits for that answer and resumes the same retry schedule.
  const persist = () => {
    if (!holdFilePath) return;
    try {
      const saved = state.hold || state.probation?.hold;
      if (!saved) {
        fsImpl.rmSync(holdFilePath, { force: true });
        return;
      }
      fsImpl.mkdirSync(path.dirname(holdFilePath), { recursive: true });
      const tmp = holdFilePath + ".tmp-" + process.pid;
      fsImpl.writeFileSync(tmp, JSON.stringify({ version: kHoldFileVersion, list: listKey, ...saved, relaunched: !state.hold }), { mode: 0o600 });
      fsImpl.renameSync(tmp, holdFilePath);
    } catch (err) {
      warn("could not save the hold: " + String(err?.message || err));
    }
  };

  // A hold saved by an earlier run of AlphaClaw, so a restart with the same
  // broken inputs launches nothing. Only a regular 0600 file owned by this
  // user, for the same list, counts.
  const restore = () => {
    if (!holdFilePath) return null;
    let stat;
    try {
      stat = fsImpl.lstatSync(holdFilePath);
    } catch {
      return null;
    }
    const uid = getUid();
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || (uid != null && stat.uid !== uid)) {
      warn("ignoring " + holdFilePath + ": not a 0600 file AlphaClaw wrote");
      return null;
    }
    try {
      const saved = JSON.parse(fsImpl.readFileSync(holdFilePath, "utf8"));
      if (saved?.version !== kHoldFileVersion || saved.list !== listKey || !Array.isArray(saved.missing)) return null;
      const missing = typedMissing(saved.missing);
      return {
        missing,
        source: String(saved.source || "restored"),
        message: "",
        inputHash: String(saved.inputHash || ""),
        at: Number(saved.at) || now(),
        autoRetries: Number(saved.autoRetries) || 0,
        nextAutoRetryAt: Number.isFinite(saved.nextAutoRetryAt) ? saved.nextAutoRetryAt : null,
        probation: saved.probation === true || (saved.probation == null && (saved.source === "while_running" || needsProbation(missing))),
        relaunched: saved.relaunched === true,
      };
    } catch {
      return null;
    }
  };

  const enterHold = ({ missing, source, generation = null }) => {
    // A relaunch on probation that fails the same way resumes the hold it
    // left and its retry schedule, so a retry cannot restart the clock; the
    // owner, last told the gateway was starting, hears of the hold again.
    const earlier = state.hold || state.probation?.hold || null;
    const fresh = !earlier;
    const tell = !state.hold;
    state.probation = null;
    const rows = typedMissing(missing);
    state.hold = {
      missing: rows,
      source,
      message: "",
      inputHash: inputHash(),
      at: fresh ? now() : earlier.at,
      autoRetries: fresh ? 0 : earlier.autoRetries,
      nextAutoRetryAt: fresh ? now() + kAutoRetryDelaysMs[0] : earlier.nextAutoRetryAt,
      probation: Boolean(earlier?.probation) || needsProbation(rows),
    };
    state.hold.message = describeHold(state.hold);
    state.verdict = { generation, state: "missing", at: now() };
    state.pendingMissing = null;
    persist();
    warn("holding the gateway (" + source + "): " + state.hold.message);
    if (tell) {
      sendNotice(
        [
          "🐺 *AlphaClaw Watchdog*",
          "🔴 Gateway held: a required plugin is not loaded",
          state.hold.message,
          "Telegram, webhooks and scheduled jobs are paused until it loads. AlphaClaw's setup page and rescue session are still up.",
          "Fix the plugin, then press Retry on the setup page (Health). AlphaClaw also retries by itself when the plugin or its config changes.",
          "The list comes from " + kRequiredPluginsEnvKey + " in the deployment env.",
        ].join("\n"),
        "required-plugins-hold-" + now(),
      );
    }
  };

  const clearHold = (reason) => {
    if (!state.hold) return null;
    const cleared = state.hold;
    state.hold = null;
    persist();
    log("hold cleared (" + reason + ")");
    return cleared;
  };

  const refusal = () => ({
    code: "required_plugins_hold",
    ids: state.hold.missing.map((row) => row.id),
    message: state.hold.message,
  });

  // prepareGatewayLaunch calls this before every launch. A restart's check
  // before its stop while a gateway serves (beforeStop) refuses the restart
  // but holds nothing: the serving gateway keeps running, so a hold could
  // never be cleared by a probe. The owner hears of it once per cause.
  let lastRestartRefusal = null;
  const launchGate = ({ beforeStop = false } = {}) => {
    if (!configured) return null;
    // Run without it covers its own relaunch. Past that, a launch the check
    // lets through ends it once that gateway listens (onListening), and a
    // restart the check refuses leaves it in place: the gateway it covers
    // keeps serving.
    if (state.override && state.override.launches < 1) {
      state.override.launches += 1;
      return null;
    }
    if (state.hold) return refusal();
    let check;
    try {
      check = staticPreflight({ cfg: readConfig(), list, fsImpl, baseDir });
    } catch (err) {
      warn("pre-launch check could not run: " + String(err?.message || err));
      if (state.override) state.override.ending = true;
      return null;
    }
    if (!check.missing.length) {
      lastRestartRefusal = null;
      if (state.override) state.override.ending = true;
      return null;
    }
    if (!beforeStop) {
      if (state.override) log("the run-without override ended with this launch");
      state.override = null;
      enterHold({ missing: check.missing, source: "before_launch" });
      return refusal();
    }
    const message = describeHold({ missing: check.missing });
    warn("restart refused; the running gateway keeps serving: " + message);
    if (lastRestartRefusal !== message) {
      lastRestartRefusal = message;
      sendNotice(
        [
          "🐺 *AlphaClaw Watchdog*",
          "🟠 Gateway restart refused: a required plugin would not load",
          message,
          "The running gateway keeps serving with the plugins it already loaded, but the change that asked for the restart is not live. Fix the plugin or its openclaw.json entry, then restart again.",
        ].join("\n"),
        "required-plugins-restart-refused-" + now(),
      );
    }
    return { code: "required_plugins_hold", ids: check.missing.map((row) => row.id), message, held: false };
  };

  // The probe of a retry waits for this stop, so it never sees the held
  // gateway still exiting.
  const stopForHold = () => {
    const stopping = (async () => {
      const hold = state.hold;
      if (!hold) return;
      try {
        await stopGatewayForHold({ ids: hold.missing.map((row) => row.id), message: hold.message });
      } catch (err) {
        warn("could not stop the gateway: " + String(err?.message || err));
      }
      if (state.hold !== hold) return;
      let serving = false;
      try {
        serving = await isGatewayServing();
      } catch {}
      if (state.hold !== hold) return;
      if (!serving) {
        if (hold.stopFailed) log("the held gateway is stopped now");
        state.hold = { ...hold, stopFailed: false };
        persist();
        return;
      }
      state.hold = { ...hold, stopFailed: true };
      persist();
      warn("the gateway is still serving without its required plugin; trying to stop it again in a minute");
      if (!hold.stopFailed) {
        sendNotice(
          [
            "🐺 *AlphaClaw Watchdog*",
            "🔴 AlphaClaw could not stop the gateway after a required plugin failed to load",
            hold.message,
            "The gateway is still serving without it. AlphaClaw tries to stop it again every minute; webhooks stay refused.",
          ].join("\n"),
          "required-plugins-stop-failed-" + hold.at,
        );
      }
    })();
    state.stopping = stopping;
    return stopping.finally(() => {
      if (state.stopping === stopping) state.stopping = null;
    });
  };

  const requiredIdsOf = (id) => list.ids.filter((required) => id === required || id === kAnyRequiredPlugin);

  const recordBlockedHooks = (generation, ids = []) => {
    if (state.blockedHooks.generation !== generation) state.blockedHooks = { generation, ids: new Map() };
    for (const row of ids || []) {
      const id = normalizePluginId(typeof row === "string" ? row : row?.id);
      // A workspace plugin in place of an installed one is only a problem for
      // a required id.
      if (!id || (typeof row !== "string" && !requiredIdsOf(id).length)) continue;
      state.blockedHooks.ids.set(id, typeof row === "string" ? id : { id, state: row.state });
    }
    return [...state.blockedHooks.ids.values()];
  };

  const getBlockedHookIdsForGeneration = (generation) =>
    state.blockedHooks.generation === generation ? [...state.blockedHooks.ids.values()] : [];

  const hasAllowlistedPlugins = () => {
    try {
      return getAllowlistedPluginIds(readConfig()).length > 0;
    } catch {
      return false;
    }
  };

  const shouldPoll = () =>
    configured || (typeof requestGateway === "function" && hasAllowlistedPlugins());

  const notifyAllowlistIssues = ({ generation = null, body = null, heldIds = new Set() } = {}) => {
    let allowlistIssues;
    try {
      const cfg = readConfig();
      allowlistIssues = findUnhealthyAllowlistedPlugins({
        body,
        cfg,
        blockedHookIds: getBlockedHookIdsForGeneration(generation),
      }).filter((row) => !heldIds.has(row.id));
    } catch {
      return;
    }
    if (allowlistIssues.length === 0) return;
    const issueKey = allowlistIssues.map((row) => row.id + ":" + row.state).sort().join(",");
    if (
      state.notifiedAllowlistIssues &&
      state.notifiedAllowlistIssues.generation === generation &&
      state.notifiedAllowlistIssues.issueKey === issueKey
    ) {
      return;
    }
    state.notifiedAllowlistIssues = { generation, issueKey };
    const summary = allowlistIssues
      .map((row) => "`" + row.id + "` (`" + row.state + "`)")
      .join(", ");
    warn("allowlisted plugin issue detected: " + describeMissing(allowlistIssues));
    const noticeHash = require("crypto").createHash("sha256").update(issueKey).digest("hex").slice(0, 12);
    sendNotice(
      [
        "🐺 *AlphaClaw Watchdog*",
        "🟠 Allowlisted plugin issue detected",
        "Plugins with errors or blocked hooks: " + summary + ".",
        "Check `plugins.entries.<id>.hooks` and gateway logs — a plugin with blocked hooks or load errors may be silently inactive.",
      ].join("\n"),
      "required-plugins-allowlist-issue-" + String(generation ?? "0") + "-" + noticeHash,
    );
  };

  const onPluginDiagnostic = ({ generation = null, pluginId = "", state: problem = "" } = {}) => {
    if (state.stopped) return;
    const normalized = normalizePluginId(pluginId);
    if (!normalized) return;
    recordBlockedHooks(generation, [problem ? { id: normalized, state: problem } : normalized]);
    if (
      configured &&
      !state.hold &&
      !state.override &&
      requiredIdsOf(normalized).length > 0 &&
      state.verdict.generation === generation &&
      state.verdict.state === "verified"
    ) {
      enterHold({
        missing: requiredIdsOf(normalized).map((id) => ({ id, state: problem || "hooks_blocked" })),
        source: "while_running",
        generation,
      });
      void stopForHold();
    }
    const heldIds = new Set((state.hold?.missing || []).map((row) => row.id));
    notifyAllowlistIssues({ generation, body: null, heldIds });
  };

  const onListening = ({ generation = null, line = "", blockedHookIds = [] } = {}) => {
    if (state.stopped) return;
    if (generation != null) state.listenedGeneration = generation;
    const allBlocked = recordBlockedHooks(generation, blockedHookIds);
    if (!configured) {
      notifyAllowlistIssues({ generation, body: null });
      if (shouldPoll()) schedule(5 * 1000);
      return;
    }
    if (state.override && !state.override.ending) {
      state.verdict = { generation, state: "overridden", at: now() };
      return;
    }
    if (state.override) {
      log("the run-without override ended with this restart");
      state.override = null;
    }
    const parsed = parseListeningLine(line);
    const judged = parsed
      ? judgeLoadedIds({ loadedIds: parsed.ids, blockedHookIds: allBlocked, list })
      : null;
    if (judged?.verdict === "missing") {
      enterHold({ missing: judged.missing, source: "after_start", generation });
      void stopForHold();
      notifyAllowlistIssues({
        generation,
        body: null,
        heldIds: new Set(judged.missing.map((row) => row.id)),
      });
      return;
    }
    // The listening line names loaded plugins, not their runtime state: after
    // a hold plugins.list called a loaded plugin not active (a failed service),
    // only plugins.list confirms the relaunch.
    if (!parsed || state.probation) {
      state.verdict = { generation, state: "unverified", at: now(), listenedAt: now() };
      warn(parsed ? "confirming the relaunch with plugins.list" : "the gateway's listening line does not list its plugins; asking plugins.list");
      schedule(1000);
      return;
    }
    state.verdict = { generation, state: "verified", at: now() };
    state.unverifiedSince = null;
    state.unverifiedNoticeSent = false;
    log("required plugins loaded: " + list.ids.join(", "));
    notifyAllowlistIssues({ generation, body: null });
  };

  const onGatewayReady = ({ generation = null } = {}) => {
    if (state.stopped || !configured || state.hold || state.override) return;
    if (generation == null || state.listenedGeneration === generation) return;
    if (state.verdict.generation === generation && state.verdict.state === "verified") return;
    schedule(1000);
  };

  const checkRunning = async () => {
    if (typeof requestGateway !== "function") return;
    if (!configured) {
      if (!hasAllowlistedPlugins()) return;
      if (!(await isGatewayServing())) return;
      const generation = getGatewayGeneration();
      let body = null;
      try {
        body = await requestGateway("plugins.list", {}, kPluginsListTimeoutMs);
      } catch {
        return;
      }
      if (getGatewayGeneration() !== generation) return;
      notifyAllowlistIssues({ generation, body });
      return;
    }
    if (state.hold || state.override) return;
    if (!(await isGatewayServing())) return;
    const generation = getGatewayGeneration();
    const hasObservedRunning =
      (generation != null && state.listenedGeneration === generation) ||
      (state.verdict.generation === generation && state.verdict.state === "verified");
    const bootStartedAt =
      !hasObservedRunning && typeof getGatewayBootStartedAt === "function"
        ? getGatewayBootStartedAt(generation)
        : null;
    let bootCompletedWithoutListening = false;
    if (Number.isFinite(bootStartedAt)) {
      let elapsedMs = Math.max(0, now() - bootStartedAt);
      let ready = false;
      if (elapsedMs < effectiveStartupGraceMs && typeof isGatewayReady === "function") {
        try {
          ready = Boolean(await isGatewayReady());
        } catch {
          ready = false;
        }
        if (state.hold || state.override || state.stopped || getGatewayGeneration() !== generation) return;
        elapsedMs = Math.max(0, now() - bootStartedAt);
      }
      const observedAfterAwait =
        (generation != null && state.listenedGeneration === generation) ||
        (state.verdict.generation === generation && state.verdict.state === "verified");
      const stillManagedBoot =
        typeof getGatewayBootStartedAt === "function" &&
        Number.isFinite(getGatewayBootStartedAt(generation));
      if (!observedAfterAwait) {
        if (stillManagedBoot && elapsedMs < effectiveStartupGraceMs && !ready) {
          if (state.pendingMissing?.generation === generation) state.pendingMissing = null;
          const remainingMs = effectiveStartupGraceMs - elapsedMs;
          if (remainingMs < kTickMs) schedule(Math.max(1000, remainingMs));
          return;
        }
        if (ready || elapsedMs >= effectiveStartupGraceMs) {
          bootCompletedWithoutListening = true;
        }
      }
    }
    const blockedHookIds = getBlockedHookIdsForGeneration(generation);
    let body = null;
    let judged;
    try {
      body = await requestGateway("plugins.list", {}, kPluginsListTimeoutMs);
      judged = judgePluginsList({ body, blockedHookIds, list });
    } catch {
      judged = { verdict: "unverified", missing: [] };
    }
    // An answer from a gateway a restart replaced while it was asked says
    // nothing about the one serving now.
    if (state.hold || state.override || getGatewayGeneration() !== generation) return;
    if (body) {
      const heldIds = new Set((judged.missing || []).map((row) => row.id));
      notifyAllowlistIssues({ generation, body, heldIds });
    }
    if (judged.verdict === "active") {
      state.verdict = { generation, state: "verified", at: now() };
      state.pendingMissing = null;
      if (state.probation) {
        state.probation = null;
        persist();
      }
      state.unverifiedSince = null;
      state.unverifiedNoticeSent = false;
      return;
    }
    if (judged.verdict === "unverified") {
      state.unverifiedSince = state.unverifiedSince ?? now();
      const expired = now() - state.unverifiedSince >= kUnverifiedNoticeMs;
      if (expired || !(state.verdict.state === "verified" && state.verdict.generation === generation)) {
        const listenedAt = state.verdict.generation === generation ? state.verdict.listenedAt : null;
        state.verdict = { generation, state: "unverified", at: now(), listenedAt };
      }
      if (expired && !state.unverifiedNoticeSent) {
        state.unverifiedNoticeSent = true;
        sendNotice(
          ["🐺 *AlphaClaw Watchdog*", "🟠 AlphaClaw cannot confirm the required plugins are loaded (the gateway does not answer plugins.list). Webhooks are paused; Telegram keeps running."].join("\n"),
          "required-plugins-unverified-" + state.unverifiedSince,
        );
      }
      return;
    }
    // The first answer after a listening line that did not list plugins is
    // authoritative (the registry was attached); a running gateway must say
    // missing twice, 30 s apart, so a hot reload is not read as a loss.
    const neverVerified = !(state.verdict.generation === generation && state.verdict.state === "verified");
    const authoritative =
      (state.verdict.generation === generation && state.verdict.listenedAt != null) ||
      (bootCompletedWithoutListening && neverVerified);
    const pending = state.pendingMissing;
    if (!authoritative && !(pending && pending.generation === generation && now() - pending.at >= kRunningConfirmMs)) {
      if (!pending || pending.generation !== generation) state.pendingMissing = { generation, at: now() };
      schedule(kRunningConfirmMs);
      return;
    }
    enterHold({ missing: judged.missing, source: "while_running", generation });
    await stopForHold();
  };

  // Leaving a hold: the static check, then a probe boot with channels off,
  // then (only if every required plugin loaded) the real launch.
  const attemptExit = async (reason) => {
    if (!state.hold) return { ok: true, notHeld: true };
    if (state.attempt) return state.attempt;
    state.attempt = (async () => {
      if (state.stopping) await state.stopping;
      if (!state.hold || state.override || state.stopped) return { ok: false, reason: "superseded" };
      state.lastAttempt = { at: now(), reason };
      const hash = inputHash();
      const check = staticPreflight({ cfg: readConfig(), list, fsImpl, baseDir });
      if (check.missing.length) {
        state.hold = { ...state.hold, missing: check.missing.slice(0, 20), inputHash: hash };
        state.hold.message = describeHold(state.hold);
        persist();
        return { ok: false, reason: "before_launch", message: state.hold.message };
      }
      const probe = await runProbe();
      if (!state.hold || state.override || state.stopped) return { ok: false, reason: "superseded" };
      const parsed = probe?.ok ? parseListeningLine(probe.line) : null;
      const judged = parsed
        ? judgeLoadedIds({ loadedIds: parsed.ids, blockedHookIds: probe.blockedHookIds, list })
        : null;
      if (!judged || judged.verdict !== "active") {
        const missing = judged?.missing?.length
          ? judged.missing
          : state.hold.missing;
        state.hold = { ...state.hold, missing: missing.slice(0, 20), inputHash: hash };
        state.hold.message = describeHold(state.hold);
        persist();
        const why = judged ? "probe_missing" : "probe_" + String(probe?.reason || "unreadable");
        log("still held after " + reason + " (" + why + ")");
        return { ok: false, reason: why, message: state.hold.message, ...(probe?.detail ? { detail: probe.detail } : {}) };
      }
      state.probation = state.hold.probation ? { hold: state.hold } : null;
      clearHold(reason);
      state.verdict = { generation: null, state: "pending", at: now() };
      try {
        await relaunch({ reason });
      } catch (err) {
        const message = String(err?.message || err).slice(0, 300);
        warn("relaunch after the hold failed: " + message);
        return { ok: false, reason: "relaunch_failed", message: "The required plugins load, but the gateway did not start: " + message };
      }
      sendNotice(["🐺 *AlphaClaw Watchdog*", "🟢 Required plugins load again; the gateway is starting."].join("\n"), "required-plugins-clear-" + now());
      return { ok: true };
    })();
    try {
      return await state.attempt;
    } finally {
      state.attempt = null;
    }
  };

  const holdTick = async () => {
    const hold = state.hold;
    if (!hold || state.attempt || state.stopping) return;
    // A hold must have no gateway serving: one whose stop failed, or one an
    // AlphaClaw restart found running under a saved hold, is stopped first.
    if (await isGatewayServing()) {
      if (state.hold === hold) await stopForHold();
      return;
    }
    const sinceAttempt = state.lastAttempt ? now() - state.lastAttempt.at : Infinity;
    if (inputHash() !== hold.inputHash && sinceAttempt >= kInputRetryMinGapMs) {
      await attemptExit("inputs_changed");
      return;
    }
    if (hold.nextAutoRetryAt != null && now() >= hold.nextAutoRetryAt) {
      const autoRetries = hold.autoRetries + 1;
      state.hold = { ...hold, autoRetries, nextAutoRetryAt: autoRetries < kAutoRetryDelaysMs.length ? now() + kAutoRetryDelaysMs[autoRetries] : null };
      persist();
      await attemptExit("scheduled_retry");
    }
  };

  const tick = async () => {
    try {
      if (state.hold) await holdTick();
      else await checkRunning();
    } catch (err) {
      warn("check failed: " + String(err?.message || err));
    }
  };

  function schedule(delayMs = kTickMs) {
    if (state.stopped || !shouldPoll()) return;
    if (state.timer) clearTimer(state.timer);
    state.timer = setTimer(async () => {
      state.timer = null;
      await tick();
      if (!state.timer) schedule(kTickMs);
    }, delayMs);
    state.timer?.unref?.();
  }

  const start = () => {
    state.stopped = false;
    if (!configured) {
      if (shouldPoll()) schedule(5 * 1000);
      return;
    }
    const restored = restore();
    if (restored) {
      const { relaunched, ...saved } = restored;
      const hold = { ...saved, message: saved.message || describeHold(saved) };
      if (relaunched) {
        state.probation = { hold };
        warn("restored a relaunch still waiting for plugins.list to confirm: " + hold.message);
      } else {
        state.hold = hold;
        warn("restored a hold from before this start: " + hold.message);
      }
    }
    log("required: " + [...list.ids, ...list.malformed].join(", "));
    schedule(5 * 1000);
  };

  const stop = () => {
    state.stopped = true;
    if (state.timer) clearTimer(state.timer);
    state.timer = null;
  };

  // A person's Retry on the setup page (humans only; the route checks).
  const retry = async () => {
    if (!state.hold) return { ok: true, notHeld: true };
    const unchanged = inputHash() === state.hold.inputHash;
    const result = await attemptExit("person_retry");
    return { ...result, inputsUnchanged: unchanged };
  };

  // A person runs the gateway without the required plugins until the next
  // gateway restart (humans only; the route checks).
  const override = async () => {
    if (!configured) return { ok: false, reason: "not_configured" };
    if (state.attempt) return { ok: false, reason: "attempt_in_flight", message: "A retry is checking the plugin right now; try again when it finishes." };
    const ids = state.hold ? state.hold.missing.map((row) => row.id) : [...list.ids];
    state.override = { at: now(), launches: 0, ids };
    state.probation = null;
    const cleared = clearHold("override");
    if (!cleared) persist();
    state.verdict = { generation: null, state: "overridden", at: now() };
    warn("a person chose to run without: " + ids.join(", "));
    sendNotice(
      ["🐺 *AlphaClaw Watchdog*", "🟠 Running WITHOUT required plugin(s) " + ids.join(", ") + " until the next gateway restart. A person chose this on the setup page."].join("\n"),
      "required-plugins-override-" + state.override.at,
    );
    try {
      await relaunch({ reason: "override" });
    } catch (err) {
      const message = String(err?.message || err).slice(0, 300);
      warn("relaunch after the override failed: " + message);
      state.override = null;
      if (cleared) {
        state.hold = cleared;
        persist();
      }
      return { ok: false, reason: "relaunch_failed", message: "The gateway did not start, so the run-without choice was dropped: " + message };
    }
    return { ok: true };
  };

  const describeState = () => {
    if (!configured) return "off";
    if (state.hold) return "held";
    if (state.override) return "overridden";
    if (state.verdict.state === "verified" && state.verdict.generation === getGatewayGeneration()) return "verified";
    if (state.verdict.state === "unverified") return "unverified";
    return "pending";
  };

  const getStatus = () => ({
    configured,
    envKey: kRequiredPluginsEnvKey,
    ids: [...list.ids],
    malformed: [...list.malformed],
    state: describeState(),
    hold: state.hold
      ? {
          missing: state.hold.missing,
          source: state.hold.source,
          message: state.hold.message,
          since: iso(state.hold.at),
          nextAutoRetryAt: iso(state.hold.nextAutoRetryAt),
          inputsChanged: readInputsChanged(),
          stopFailed: Boolean(state.hold.stopFailed),
        }
      : null,
    override: state.override ? { since: iso(state.override.at), ids: state.override.ids } : null,
    unverifiedSince: iso(state.unverifiedSince),
    lastAttempt: state.lastAttempt ? { at: iso(state.lastAttempt.at), reason: state.lastAttempt.reason } : null,
    attemptInFlight: Boolean(state.attempt),
  });

  const isHeld = () => Boolean(state.hold);

  // The agent-facing refusal for restart and repair during a hold.
  const describeHoldRefusal = () =>
    state.hold
      ? {
          ok: false,
          code: "required_plugins_hold",
          error: "The gateway is held because a required plugin is not loaded: " + describeMissing(state.hold.missing) + ".",
          ids: state.hold.missing.map((row) => row.id),
          detail: state.hold.message,
          fix: "A person fixes the plugin (or its openclaw.json entry), or presses Retry on the setup page.",
          recovery: "Ask a human. Do not retry the restart or repair; the hold refuses every launch until the plugin loads.",
          sideEffects: "none",
          doc: kDocAnchor,
        }
      : null;

  // Express middleware for /hooks and /webhook.
  const hookGate = (req, res, next) => {
    const current = describeState();
    if (current === "off" || current === "verified" || current === "overridden") return next();
    res.set("Retry-After", "60");
    return res.status(503).json({
      ok: false,
      code: "required_plugin_unverified",
      error: "Service Unavailable",
      detail: current === "held"
        ? "the gateway is held until its required plugins load"
        : "AlphaClaw has not yet confirmed the gateway's required plugins are loaded",
      retryAfterSeconds: 60,
    });
  };

  return {
    configured,
    launchGate,
    onListening,
    onGatewayReady,
    onPluginDiagnostic,
    getBlockedHookIds: () => getBlockedHookIdsForGeneration(getGatewayGeneration()),
    checkRunning,
    attemptExit,
    retry,
    override,
    start,
    stop,
    getStatus,
    isHeld,
    describeHoldRefusal,
    hookGate,
  };
};

// Doctor card while the gateway is held or the plugins cannot be confirmed.
const buildRequiredPluginsCards = (status, { sanitize = (text) => text } = {}) => {
  if (!status?.configured) return [];
  if (status.state === "held" && status.hold) {
    return [{
      sourceKey: "det:required-plugins-held",
      priority: "P1",
      category: "config",
      title: "Gateway held: a required plugin is not loaded",
      summary: sanitize(status.hold.message),
      recommendation: sanitize("Fix the plugin or its openclaw.json entry, then press Retry on the Health page. AlphaClaw retries by itself when the plugin or its config changes. The list comes from " + kRequiredPluginsEnvKey + " in the deployment env."),
      evidence: [{ type: "text", text: sanitize("code required_plugins_hold; since " + status.hold.since + "; source " + status.hold.source) }],
      targetPaths: [],
      fixPrompt:
        "Read alphaclaw admin GET /api/required-plugins/status. Find why the named plugin does not load (its files under plugins.load.paths, its openclaw.json entry, the gateway log). " +
        "You may repair the plugin's files or its config entry. Never remove a plugin from the required list, never press Retry or Run without it for the owner, and never restart the gateway to get around the hold.",
    }];
  }
  if (status.state === "unverified" && status.unverifiedSince) {
    return [{
      sourceKey: "det:required-plugins-unverified",
      priority: "P2",
      category: "config",
      title: "Required plugins cannot be confirmed",
      summary: sanitize("The gateway has not answered plugins.list since " + status.unverifiedSince + ", so webhooks are paused."),
      recommendation: sanitize("Check that the gateway is healthy; webhooks resume as soon as it confirms the required plugins are loaded."),
      evidence: [{ type: "text", text: "code required_plugin_unverified" }],
      targetPaths: [],
      fixPrompt: "Read alphaclaw admin GET /api/required-plugins/status and the watchdog status. Do not restart the gateway only to clear this.",
    }];
  }
  return [];
};

module.exports = { createRequiredPluginsGuard, buildRequiredPluginsCards };
