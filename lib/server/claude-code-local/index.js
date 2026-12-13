// Local Claude Code rescue session — spawns `claude remote-control` on THIS
// box inside a detached tmux session and extracts its claude.ai/code/<id>
// Remote Control URL, so the sidebar launcher can jump the operator into a
// session with hands on the actual machine.
//
//   click/incident/boot ─▶ [file-locked mutex] ─▶ adopt? ─▶ tmux new-session
//         │                                          │            │ remain-on-exit
//         │                                   state.json URL      ▼
//         │                                   (identity-bound)  URL watcher (500ms, gen-guarded)
//         ▼                                                       │ trust auto-answer
//   GET status  ◀── snapshot (probes memoized, NEVER spawns) ◀────┤ auth-gate detectors
//                                                                 ▼
//               running {linkToken} → /rescue/<token> 302 → claude.ai URL
//               (session.sessionUrl stays internal; the wrapper is revoked
//                whenever session state clears — stop, reap, replace)
//
// Auth reality (binary-verified + fixture-pinned): Remote Control REFUSES
// API keys — it needs full-scope OAuth from `claude auth login` under THIS
// service's dedicated HOME, and ANTHROPIC_API_KEY must be absent from the
// child env. buildRescueEnv() is therefore an allowlist (the overseer's
// discipline, watchdog-overseer.js), and the guided login flow below drives
// `claude auth login` in a script(1) PTY, surfacing the OAuth URL to the UI
// and forwarding the pasted code.
//
// Concurrency: ONE lifecycle mutex (in-process op slot + cross-process file
// lock — overlapping AlphaClaw generations exist during self-restart) around
// every mutation, held through spawn but never through the URL wait; a
// generation counter makes stale async completions (URL watcher, login
// watcher) no-ops after stop/restart.
//
// Incident evidence (issue #76, B4 — "the rescue session starts informed"):
//
//   incident open/escalation ─▶ ensureForIncident(context{fingerprint, cause…})
//         │
//         ├─ managed CLAUDE.md (static, incident-free — Codex 12)
//         ├─ INCIDENT-<id>.md ◀── operator prompt (cause/versions/plan) +
//         │                      crash evidence + boot reports + diagnose
//         │                      (incident-bundle.js: redacted, fenced, capped)
//         ▼
//   no live session ─▶ startSession({ contextKey: fingerprint })  (bundle FIRST)
//   live session, same fingerprint ─▶ appendBootReport (## Boot <n>) — the ONLY
//   pointer is the notification line; nothing is ever typed into the pane
//   (Codex 13: no sendKeys). Every write lands in dirs.workspace, the directory
//   this service created — never in an operator-chosen CLAUDE_CODE_LOCAL_CWD.
//   Every evidence step is fail-open: a write failure costs one log line and
//   the spawn proceeds without the bundle.
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { spawnInPty, hasScriptCommand } = require("../pty-process");
const { timingSafeStringEqual } = require("../utils/timing-safe");
const { writeFileAtomic } = require("../utils/safe-file");
const { createTmuxDriver } = require("./tmux");
const {
  stripAnsi,
  extractRemoteControlUrl,
  extractRemoteControlUrlFromBanner,
  extractOauthUrl,
  detectAuthGateError,
  detectTrustPrompt,
  detectRemoteControlConfirm,
  detectWorkspaceNotTrusted,
  detectLoginSuccess,
  detectLoginFailure,
  detectBridgeDisconnect,
} = require("./tui");
const { readStateFile, writeStateFile, clearStateFile } = require("./state-file");
const {
  writeIncidentBundle,
  appendBootReport,
  writeManagedClaudeMd,
  incidentBundleFileName,
} = require("./incident-bundle");
const {
  buildSecretReplacements,
  parseJsonFromNoisyOutput,
  isTruthyEnvFlag,
} = require("../helpers");
const constants = require("../constants");
const { composeOperatorPrompt } = require("./operator-prompt");

const kProbeTtlMs = 60_000;
const kProbeTimeoutMs = 10_000;
const kUrlPollMs = 500;
// Server concludes before the client's 90s poll cap — a cold claude boot
// (feature-flag fetch on a slow network) can pass 45s, so 60s.
const kUrlDeadlineMs = 60_000;
const kTrustWatchMs = 250;
const kLoginPollMs = 250;
const kLoginTtlMs = 10 * 60 * 1000;
const kPtyBufferMaxChars = 200_000;
const kTailMaxChars = 8_000;
// Unattended spawns (autostart/incident) skip below this floor: the rescue
// session (~200MB idle TUI) must never be what OOMs the box it exists to
// save. Manual clicks stay allowed (operator judgment) with a warning.
const kMemoryFloorBytes = 500 * 1024 * 1024;
const kFileLockStaleMs = 2 * 60 * 1000;
const kLoginCodeMaxChars = 512;
const kChildKillGraceMs = 3_000;

const kPermissionModes = new Set(["default", "acceptEdits", "bypassPermissions"]);
const kDisabledValues = new Set(["0", "false", "no", "off"]);
// A crash fingerprint is a hex digest (gateway-crash-cause.js); anything else
// shaped is refused before it can key a bundle or a persisted contextKey.
const kFingerprintPattern = /^[a-f0-9]{6,64}$/i;
const normalizeFingerprint = (value) =>
  typeof value === "string" && kFingerprintPattern.test(value) ? value.toLowerCase() : null;

const createClaudeCodeLocalService = ({
  env = process.env,
  fsModule = fs,
  spawnImpl = undefined, // threads into spawnInPty (login PTY / script hosting)
  execFileImpl = undefined, // threads into the tmux driver
  runStream = null, // createRunStream() instance for claude probes
  tmux = null, // injectable driver for tests
  getResources = null, // () => getSystemResources() shape
  hasScriptCommandImpl = hasScriptCommand, // injectable: script(1) presence
  nowFn = Date.now,
  logger = console,
  sessionName = constants.kClaudeCodeLocalSessionName,
  // () => public base URL for links that leave the box (notification lines);
  // server.js passes resolveSetupUrl. HTTP responses use getBaseUrl(req)
  // route-side instead — this injectable is only for request-less contexts.
  resolveExternalBaseUrl = null,
  // #76 B4 evidence seams for the incident hook (all optional, all fail-open):
  //   readBootReports()            → the boot-report reader's record
  //   collectDiagnoseMarkdown()    → Promise<string> (the live diagnose bundle)
  //   buildRedactor()              → (text) => string, built once per write
  //                                  from the box's collected secret set
  incidentEvidence = null,
  paths = {},
  timers = {},
} = {}) => {
  const dirs = {
    root: paths.root || constants.kClaudeCodeLocalDir,
    home: paths.home || constants.kClaudeCodeLocalHomeDir,
    workspace: paths.workspace || constants.kClaudeCodeLocalWorkspaceDir,
    stateFile: paths.stateFile || constants.kClaudeCodeLocalStateFile,
    socket: paths.socket || constants.kClaudeCodeLocalSocketPath,
    lockFile: paths.lockFile || constants.kClaudeCodeLocalLockFile,
  };
  const intervals = {
    probeMs: timers.probeMs ?? kProbeTtlMs,
    urlPollMs: timers.urlPollMs ?? kUrlPollMs,
    urlDeadlineMs: timers.urlDeadlineMs ?? kUrlDeadlineMs,
    trustWatchMs: timers.trustWatchMs ?? kTrustWatchMs,
    loginPollMs: timers.loginPollMs ?? kLoginPollMs,
    loginTtlMs: timers.loginTtlMs ?? kLoginTtlMs,
  };
  const driver =
    tmux ||
    createTmuxDriver({ socketPath: dirs.socket, execFileImpl: execFileImpl });

  // ---------------------------------------------------------------- state --
  let generation = 0;
  let currentOp = null; // { name } — one mutation at a time, busy otherwise
  // NOTE: session.sessionUrl is the RAW upstream claude.ai URL — internal
  // only, it must never cross the API boundary. Callers get the revocable
  // wrapper path (/rescue/<linkToken>) via rescueLinkPath().
  let session = null; // { phase, hosting, mode, cwd, spawnedBy, startedAt, generation, sessionId, sessionUrl, linkToken, panePid, proc?, buffer? }
  let login = null; // { phase, proc, buffer, oauthUrl, startedAt, generation }
  let lastLogin = null; // { phase: "success"|"failed", error? } for the modal
  let lastError = null; // { code, message, tailSanitized, at }
  let lastExitTail = null; // sanitized death screen for the tail endpoint
  let stopping = false;
  let probeState = null; // { at, installed, claudeVersion, loggedIn, tmuxOk, tmuxVersion, versionWarning }
  let probeInFlight = null;
  let probeTimer = null;
  let loginCodeSecrets = []; // pasted codes — redacted from every tail/log
  let disposed = false;
  // Last incident bundle written/appended — the notification line's pointer.
  let lastEvidence = null; // { incidentId, path, fileName, appended, at }
  // Evidence writes serialize: two incident events in flight must not
  // interleave their read-modify-write of the same INCIDENT-<id>.md.
  let evidenceQueue = Promise.resolve();

  // SIGTERM then SIGKILL after a grace: a wedged PTY child (login or script
  // host) that ignores the polite signal must not leak.
  const killChild = (proc) => {
    if (!proc) return;
    try {
      proc.kill("SIGTERM");
    } catch {}
    const t = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {}
    }, kChildKillGraceMs);
    t.unref?.();
  };

  const log = (message) => {
    try {
      logger.log?.(`[claude-code-local] ${message}`);
    } catch {}
  };
  const warnLog = (message) => {
    try {
      (logger.warn || logger.log || (() => {})).call(
        logger,
        `[claude-code-local] ${message}`,
      );
    } catch {}
  };

  // --------------------------------------------------------------- config --
  const isEnabled = () =>
    !kDisabledValues.has(String(env.CLAUDE_CODE_LOCAL_ENABLED ?? "").trim().toLowerCase());
  const isAutostart = () => isTruthyEnvFlag(env.CLAUDE_CODE_LOCAL_AUTOSTART);
  const isSpawnOnIncident = () =>
    !kDisabledValues.has(
      String(env.CLAUDE_CODE_LOCAL_SPAWN_ON_INCIDENT ?? "").trim().toLowerCase(),
    );
  const configuredPermissionMode = () => {
    const raw = String(env.CLAUDE_CODE_LOCAL_PERMISSION_MODE ?? "").trim();
    if (!raw) return "acceptEdits";
    if (kPermissionModes.has(raw)) return raw;
    warnLog(`invalid CLAUDE_CODE_LOCAL_PERMISSION_MODE "${raw}" — using acceptEdits`);
    return "acceptEdits";
  };
  const configuredCwd = () => {
    const raw = String(env.CLAUDE_CODE_LOCAL_CWD ?? "").trim();
    if (!raw) return dirs.workspace;
    if (!path.isAbsolute(raw)) {
      warnLog(`CLAUDE_CODE_LOCAL_CWD is not absolute ("${raw}") — using the managed workspace`);
      return dirs.workspace;
    }
    return raw;
  };

  // Allowlist-built child env: ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN /
  // CLAUDE_CODE_OAUTH_TOKEN / DISABLE_GROWTHBOOK / CLAUDE_CODE_ROUTINE_* /
  // BROWSER are excluded BY CONSTRUCTION (Remote Control refuses key auth,
  // growthbook must evaluate, and no browser must try to open on a headless
  // box — the login flow needs the URL printed, not opened).
  const kRescueEnvKeys = ["PATH", "LANG", "LC_ALL", "TMPDIR", "NO_COLOR"];
  const buildRescueEnv = () => {
    const isolated = {};
    for (const key of kRescueEnvKeys) {
      if (env[key] !== undefined) isolated[key] = env[key];
    }
    isolated.TERM = "xterm-256color";
    isolated.HOME = dirs.home;
    isolated.CLAUDE_REMOTE_CONTROL_SESSION_NAME_PREFIX = "alphaclaw";
    return isolated;
  };

  // 0700 throughout: home/ holds the full-scope OAuth credential. This is
  // ambient-pickup hygiene, not a uid boundary (same-uid processes can read
  // anything); the dedicated HOME exists so no OTHER child (gateway, agents,
  // overseers) resolves ~/.claude here implicitly. Any future whole-rootDir
  // backup MUST exclude home/ (re-login after restore is the recovery).
  const ensureDirs = () => {
    for (const dir of [dirs.root, dirs.home, dirs.workspace]) {
      fsModule.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    const claudeJson = path.join(dirs.home, ".claude.json");
    if (!fsModule.existsSync(claudeJson)) {
      // Pre-seed first-run answers; the spawn watcher's trust auto-answer is
      // the backstop when a CLI version adds a new prompt.
      writeFileAtomic(
        claudeJson,
        `${JSON.stringify({ hasCompletedOnboarding: true }, null, 2)}\n`,
        { fsModule, mode: 0o600 },
      );
    }
  };

  // `claude remote-control` is non-interactive about trust: an untrusted
  // workspace makes it EXIT ("Workspace not trusted…", fixture
  // rc-workspace-not-trusted.txt) instead of showing the dialog the spawn
  // watcher could answer. Pre-seed per-project trust in the rescue HOME's
  // .claude.json before every spawn — for the managed empty workspace this
  // is trust in a dir the service itself created; for an operator-overridden
  // cwd it is the same consent the interactive dialog would record, and the
  // CLAUDE_CODE_LOCAL_CWD hint already warns that a custom dir's .claude/
  // config loads into sessions.
  const ensureWorkspaceTrust = (cwd) => {
    const claudeJson = path.join(dirs.home, ".claude.json");
    let config = {};
    try {
      config = JSON.parse(fsModule.readFileSync(claudeJson, "utf8"));
      if (!config || typeof config !== "object") config = {};
    } catch {}
    if (config.projects?.[cwd]?.hasTrustDialogAccepted === true) return;
    config.hasCompletedOnboarding = true;
    config.projects = { ...config.projects };
    config.projects[cwd] = {
      ...config.projects[cwd],
      hasTrustDialogAccepted: true,
    };
    try {
      writeFileAtomic(
        claudeJson,
        `${JSON.stringify(config, null, 2)}\n`,
        { fsModule, mode: 0o600 },
      );
    } catch (error) {
      warnLog(`workspace trust seed failed: ${error?.message}`);
    }
  };

  // -------------------------------------------------------- redaction ------
  const sanitizeText = (text, { maxChars = kTailMaxChars } = {}) => {
    let detail = stripAnsi(String(text || ""));
    for (const code of loginCodeSecrets) {
      if (code) detail = detail.split(code).join("${LOGIN_CODE}");
    }
    for (const [value, replacement] of buildSecretReplacements(env)) {
      detail = detail.split(value).join(replacement);
    }
    return detail.slice(-maxChars);
  };
  const sanitizeLine = (text) =>
    sanitizeText(text, { maxChars: 4000 }).replace(/[\r\n]+/g, " ").slice(0, 300);

  // ------------------------------------------------------------ file lock --
  // Cross-process guard for the shared tmux resource: AlphaClaw self-restart
  // (alphaclaw-version.js) briefly overlaps two server generations. PID +
  // staleness, best-effort — the in-process op slot is the primary gate.
  const acquireFileLock = () => {
    const payload = JSON.stringify({ pid: process.pid, at: nowFn() });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        fsModule.writeFileSync(dirs.lockFile, payload, { flag: "wx", mode: 0o600 });
        return true;
      } catch (error) {
        if (error?.code !== "EEXIST") {
          // Deliberately fail OPEN (the in-process mutex still serializes;
          // rescue availability under disk pressure beats the narrow
          // dual-process window) — but never silently.
          warnLog(`lifecycle lock write failed (${error?.code || error?.message}) — proceeding unlocked`);
          return true;
        }
        let holder = null;
        try {
          holder = JSON.parse(fsModule.readFileSync(dirs.lockFile, "utf8"));
        } catch {}
        const holderPid = Number(holder?.pid);
        const holderAt = Number(holder?.at);
        let holderAlive = false;
        if (Number.isFinite(holderPid) && holderPid > 0) {
          try {
            process.kill(holderPid, 0);
            holderAlive = holderPid !== process.pid;
          } catch (error) {
            // EPERM = the process exists but belongs to another uid — that is
            // an ALIVE holder, not a stale lock to steal.
            holderAlive = error?.code === "EPERM";
          }
        }
        const stale =
          !holderAlive ||
          !Number.isFinite(holderAt) ||
          nowFn() - holderAt > kFileLockStaleMs;
        if (!stale) return false;
        try {
          fsModule.rmSync(dirs.lockFile, { force: true });
        } catch {}
      }
    }
    return false;
  };
  const releaseFileLock = () => {
    try {
      const holder = JSON.parse(fsModule.readFileSync(dirs.lockFile, "utf8"));
      if (Number(holder?.pid) !== process.pid) return;
    } catch {}
    try {
      fsModule.rmSync(dirs.lockFile, { force: true });
    } catch {}
  };

  const runExclusive = async (name, fn) => {
    if (currentOp) {
      return { ok: false, code: "busy", message: `A ${currentOp.name} operation is already in progress.` };
    }
    currentOp = { name };
    if (!acquireFileLock()) {
      currentOp = null;
      return {
        ok: false,
        code: "busy",
        message: "Another AlphaClaw process holds the rescue-session lock — retry shortly.",
      };
    }
    generation += 1;
    try {
      return await fn({ generation });
    } finally {
      releaseFileLock();
      currentOp = null;
    }
  };

  // --------------------------------------------------------------- probes --
  const probeClaude = async () => {
    if (!runStream) return { installed: null, claudeVersion: null, loggedIn: null };
    const rescueEnv = buildRescueEnv();
    const version = await runStream.runStreamed({
      command: "claude",
      args: ["--version"],
      env: rescueEnv,
      cwd: dirs.home,
      timeoutMs: kProbeTimeoutMs,
    });
    if (version.error || version.code !== 0) {
      return { installed: false, claudeVersion: null, loggedIn: null };
    }
    const claudeVersion = (stripAnsi(version.tail).match(/(\d+\.\d+\.\d+)/) || [])[1] || null;
    const auth = await runStream.runStreamed({
      command: "claude",
      args: ["auth", "status"],
      env: rescueEnv,
      cwd: dirs.home,
      timeoutMs: kProbeTimeoutMs,
    });
    // The rescue env carries no API key, so loggedIn:true here can only mean
    // OAuth credentials exist under the rescue HOME — exactly what Remote
    // Control requires. A parse failure reads as logged-out (fail closed:
    // worst case is an unnecessary login prompt, never a wrong spawn).
    let loggedIn = false;
    try {
      const parsed = parseJsonFromNoisyOutput(auth.tail);
      loggedIn = parsed?.loggedIn === true;
    } catch {
      loggedIn = false;
    }
    return { installed: true, claudeVersion, loggedIn };
  };

  // Auth-gate outcome → probe memo (F131): needs_login is an authoritative
  // "not logged in"; any other gate leaves the memo alone (lastError shows it).
  const applyAuthGateToProbe = (probe, gate) => {
    if (!probe) return probe;
    if (gate === "needs_login") return { ...probe, loggedIn: false };
    return probe;
  };
  // The sessionId reconstructs the account-gated claude.ai URL canonically
  // (tui.js) — the process log is agent-readable, so log a prefix only (F133).
  const redactSessionId = (value) => {
    const text = String(value || "");
    return text.length > 8 ? `${text.slice(0, 8)}…` : text ? "…" : "(none)";
  };

  const refreshProbes = ({ force = false } = {}) => {
    if (probeInFlight) return probeInFlight;
    if (!force && probeState && nowFn() - probeState.at < intervals.probeMs) {
      return Promise.resolve(probeState);
    }
    probeInFlight = (async () => {
      try {
        ensureDirs();
      } catch (error) {
        warnLog(`ensureDirs failed: ${error?.message}`);
      }
      // Disabled with nothing live: no claude/tmux subprocess churn — the
      // stale snapshot is fine for a feature the operator switched off.
      if (!isEnabled() && !session && !login && probeState) return probeState;
      const rescueEnv = buildRescueEnv();
      // The memory floor throttles the PERIODIC probe (two claude CLI boots
      // per tick add exactly the pressure the floor exists to prevent during
      // a resource-starved incident). A forced probe is operator-initiated
      // and bounded (login verification) — it must run so a genuine login
      // never reports "failed" under memory pressure.
      const floor = memoryFloorOk();
      if (!force && !floor.ok) {
        if (!probeState) {
          warnLog(`probes deferred — ${floor.availableMb}MB available is under the floor`);
        }
        return probeState;
      }
      const [claude, tmuxProbe] = await Promise.all([
        probeClaude().catch(() => ({ installed: null, claudeVersion: null, loggedIn: null })),
        driver.hasTmux({ env: rescueEnv }).catch(() => ({ ok: false, version: "" })),
      ]);
      const versionWarning =
        claude.claudeVersion &&
        !constants.kClaudeCodeLocalTestedVersionPattern.test(claude.claudeVersion)
          ? `claude ${claude.claudeVersion} is outside the tested range — TUI parsing may need new fixtures`
          : null;
      probeState = {
        at: nowFn(),
        installed: claude.installed,
        claudeVersion: claude.claudeVersion,
        loggedIn: claude.loggedIn,
        tmuxOk: tmuxProbe.ok,
        tmuxVersion: tmuxProbe.version || null,
        versionWarning,
      };
      await checkSessionLiveness().catch(() => {});
      return probeState;
    })().finally(() => {
      probeInFlight = null;
    });
    return probeInFlight;
  };

  // ------------------------------------------------------ session helpers --
  // Revocable capability link: the only URL surfaces outside this module see.
  // Validity is bound to live session state (no TTL, no revocation list) —
  // `session = null` (stop, dead-pane reap) revokes every distributed copy.
  const kLinkTokenPattern = /^[0-9a-f]{64}$/;
  const mintLinkToken = () => crypto.randomBytes(32).toString("hex");
  const timingSafeTokenEqual = timingSafeStringEqual;
  const rescueLinkPath = () =>
    session?.linkToken ? `/rescue/${session.linkToken}` : null;
  // Origin-only, http(s)-only: a configured setup URL may carry a path
  // (/setup/rescue/… would 404), and a file:-style base has origin "null".
  // Returns null when unresolvable — callers fall back to the raw URL, never
  // to localhost (a localhost wrapper link is dead on the operator's phone).
  //
  // Loopback REJECTION is load-bearing, not hygiene: resolveSetupUrl (the
  // injected resolver) never returns empty — with no base-URL env configured
  // it falls back to "http://localhost:3000" (onboarding/workspace.js). Left
  // unfiltered, that default would ship dead localhost wrapper links in every
  // zero-config install's notifications and QR codes, and the raw-URL
  // fallback below would be dead code.
  const kLoopbackHostPattern = /^(localhost|127(?:\.\d{1,3}){3}|::1|0\.0\.0\.0)$/i;
  const externalBaseUrl = () => {
    try {
      const raw =
        typeof resolveExternalBaseUrl === "function"
          ? String(resolveExternalBaseUrl() || "").trim()
          : "";
      if (!raw) return null;
      const parsed = new URL(raw);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
      if (kLoopbackHostPattern.test(parsed.hostname)) return null;
      return parsed.origin;
    } catch {
      return null;
    }
  };

  const kDummyLinkToken = "0".repeat(64);
  const resolveRescueRedirect = (token) => {
    const candidate = String(token || "").trim();
    if (!candidate) return null;
    if (!session || session.phase !== "running" || !session.sessionUrl || !session.linkToken) {
      // Burn the same hash-compare cost as the live path: without this, an
      // unauthenticated prober could tell "no session" from "wrong token" by
      // timing — leaking that a rescue session is running on the box.
      timingSafeTokenEqual(candidate, kDummyLinkToken);
      return null;
    }
    if (!timingSafeTokenEqual(candidate, session.linkToken)) return null;
    return session.sessionUrl;
  };

  const persistSession = () => {
    if (!session) {
      clearStateFile({ filePath: dirs.stateFile, fsModule });
      return;
    }
    writeStateFile({
      filePath: dirs.stateFile,
      fsModule,
      logger,
      state: {
        sessionName,
        phase: session.phase,
        hosting: session.hosting,
        mode: session.mode,
        cwd: session.cwd,
        spawnedBy: session.spawnedBy,
        startedAt: session.startedAt,
        sessionId: session.sessionId || null,
        sessionUrl: session.sessionUrl || null,
        linkToken: session.linkToken || null,
        panePid: session.panePid || null,
        // #76 B4: the crash fingerprint this session was spawned for (or last
        // handed evidence about) — the same-fingerprint append key.
        contextKey: session.contextKey || null,
        lastError: lastError || null,
      },
    });
  };

  const panePidAlive = (pid) => {
    if (!Number.isFinite(pid) || pid <= 0) return false;
    try {
      return fsModule.existsSync(`/proc/${pid}`);
    } catch {
      return false;
    }
  };

  // has-session alone lies twice: remain-on-exit keeps dead panes "present",
  // and an SSH-attached human can add windows that outlive the claude pane.
  // Liveness = session exists AND the recorded pane PID is alive.
  const isTmuxSessionAlive = async (expectedPanePid = session?.panePid ?? null) => {
    const rescueEnv = buildRescueEnv();
    const { alive } = await driver.hasSession({ sessionName, env: rescueEnv });
    if (!alive) return { alive: false };
    // Match the RECORDED pane across all windows (-s): a human's extra window
    // must not shadow the rescue pane's liveness.
    const info = await driver.listPaneInfo({
      sessionName,
      env: rescueEnv,
      panePid: expectedPanePid,
    });
    if (!info) return { alive: false };
    if (info.paneDead) return { alive: false, paneDead: true };
    if (expectedPanePid && info.panePid && info.panePid !== expectedPanePid) {
      // No window carried the recorded pane PID → the rescue pane is gone.
      return { alive: false, identityMismatch: true };
    }
    return { alive: panePidAlive(info.panePid), panePid: info.panePid };
  };

  const isActiveSession = (expectedSession, expectedGen) =>
    !disposed &&
    Boolean(session) &&
    session === expectedSession &&
    session.generation === expectedGen;

  const isForeignPersistedState = (persisted, expectedSession) => {
    if (!persisted || !expectedSession) return false;
    if (
      persisted.panePid != null &&
      persisted.panePid !== expectedSession.panePid
    ) {
      return true;
    }
    if (
      persisted.linkToken &&
      expectedSession.linkToken &&
      !timingSafeTokenEqual(persisted.linkToken, expectedSession.linkToken)
    ) {
      return true;
    }
    return false;
  };

  const isConfirmedTmuxAbsent = (probe) => {
    if (!probe || probe.alive !== false) return false;
    if (!probe.result) return true;
    return /can't find session|no server|no such file|connection refused/i.test(
      String(probe.result.stderr || ""),
    );
  };

  const verifyTmuxOwnership = async ({ expectedSession, rescueEnv, persisted }) => {
    if (isForeignPersistedState(persisted, expectedSession)) {
      return { status: "foreign", preserveStateFile: true };
    }
    const sessionProbe = await driver
      .hasSession({ sessionName, env: rescueEnv })
      .catch(() => ({ alive: null }));
    if (sessionProbe.alive === true) {
      const liveInfo = await driver
        .listPaneInfo({
          sessionName,
          env: rescueEnv,
          panePid: expectedSession.panePid ?? null,
        })
        .catch(() => null);
      if (!liveInfo) return { status: "unverified", preserveStateFile: false };
      if (expectedSession.panePid != null) {
        if (liveInfo.panePid && liveInfo.panePid !== expectedSession.panePid) {
          return { status: "foreign", preserveStateFile: false };
        }
        return { status: "owned", preserveStateFile: false };
      }
      if (!liveInfo.paneDead) {
        const persistedMatchesOurs =
          Boolean(persisted?.linkToken) &&
          Boolean(expectedSession.linkToken) &&
          timingSafeTokenEqual(persisted.linkToken, expectedSession.linkToken) &&
          persisted.panePid == null;
        if (!persistedMatchesOurs) {
          return { status: "foreign", preserveStateFile: false };
        }
      }
      return { status: "owned", preserveStateFile: false };
    }
    if (isConfirmedTmuxAbsent(sessionProbe)) {
      return { status: "absent", preserveStateFile: false };
    }
    return { status: "unverified", preserveStateFile: false };
  };

  const reapDeadTmuxSession = async () => {
    const rescueEnv = buildRescueEnv();
    // Capture the death screen BEFORE reaping — remain-on-exit preserved it
    // exactly for this moment.
    const tail = await driver.capturePane({ sessionName, lines: 200, env: rescueEnv });
    if (tail) lastExitTail = sanitizeText(tail);
    await driver.killSession({ sessionName, env: rescueEnv });
  };

  const reapTrackedTmuxSession = async ({
    expectedSession,
    gen,
    skipCapture = false,
    onReaped = null,
  }) => {
    if (!isActiveSession(expectedSession, gen) || currentOp) return false;
    const rescueEnv = buildRescueEnv();
    const tail = skipCapture
      ? null
      : await driver
          .capturePane({ sessionName, lines: 200, env: rescueEnv })
          .catch(() => null);
    if (!isActiveSession(expectedSession, gen) || currentOp) return false;
    const outcome = await runExclusive("reap", async () => {
      if (!isActiveSession(expectedSession, gen)) return { ok: false, stale: true };
      const persisted = readStateFile({ filePath: dirs.stateFile, fsModule, logger });
      const foreignState = isForeignPersistedState(persisted, expectedSession);
      let foreignTmuxOwner = skipCapture || foreignState;
      let preserveStateFile = foreignState;
      if (!foreignTmuxOwner) {
        const ownership = await verifyTmuxOwnership({
          expectedSession,
          rescueEnv,
          persisted,
        });
        if (!isActiveSession(expectedSession, gen)) return { ok: false, stale: true };
        if (ownership.status === "unverified") return { ok: false, unverified: true };
        if (ownership.status === "foreign") {
          foreignTmuxOwner = true;
          preserveStateFile = preserveStateFile || ownership.preserveStateFile;
        }
      }
      if (foreignTmuxOwner) {
        if (typeof onReaped === "function") {
          onReaped({ tail: null, foreignTmuxOwner: true, preserveStateFile });
        }
        return { ok: true, foreignTmuxOwner: true };
      }
      if (tail) lastExitTail = sanitizeText(tail);
      await driver.killSession({ sessionName, env: rescueEnv }).catch(() => {});
      if (!isActiveSession(expectedSession, gen)) return { ok: false, stale: true };
      if (typeof onReaped === "function") {
        onReaped({ tail, foreignTmuxOwner: false, preserveStateFile: false });
      }
      return { ok: true };
    });
    return outcome?.ok === true;
  };

  const commitWatchedSessionState = async ({ expectedSession, gen, commit }) => {
    if (!isActiveSession(expectedSession, gen) || currentOp) return { committed: false };
    const rescueEnv = buildRescueEnv();
    const outcome = await runExclusive("watch-sync", async () => {
      if (!isActiveSession(expectedSession, gen)) return { ok: false, stale: true };
      const persisted = readStateFile({ filePath: dirs.stateFile, fsModule, logger });
      const ownership = await verifyTmuxOwnership({
        expectedSession,
        rescueEnv,
        persisted,
      });
      if (!isActiveSession(expectedSession, gen)) return { ok: false, stale: true };
      if (ownership.status === "foreign") {
        session = null;
        if (!ownership.preserveStateFile) persistSession();
        return { ok: false, foreignTmuxOwner: true };
      }
      if (ownership.status !== "owned") return { ok: false, unverified: true };
      commit();
      return { ok: true };
    });
    return {
      committed: outcome?.ok === true,
      foreignTmuxOwner: outcome?.foreignTmuxOwner === true,
    };
  };

  const checkSessionLiveness = async () => {
    if (!session || session.hosting !== "tmux") return;
    // Never reap while a lifecycle mutation is in flight: the "dead" session
    // this check saw may be replaced by the time cleanup runs, and a kill by
    // NAME would take out the replacement.
    if (currentOp) return;
    const targetSession = session;
    const gen = targetSession.generation;
    const liveness = await isTmuxSessionAlive(targetSession.panePid);
    if (!isActiveSession(targetSession, gen) || currentOp) return;
    if (liveness.alive) {
      if (targetSession.phase === "running") {
        const tail = await driver.capturePane({
          sessionName,
          lines: 100,
          env: buildRescueEnv(),
        });
        if (!isActiveSession(targetSession, gen)) return;
        if (tail && detectBridgeDisconnect(tail)) {
          session.warnings = ["Remote Control bridge may be disconnected — check the session"];
        } else {
          session.warnings = [];
        }
      }
      return;
    }
    const phase = targetSession.phase;
    await reapTrackedTmuxSession({
      expectedSession: targetSession,
      gen,
      skipCapture: liveness.identityMismatch === true,
      onReaped: ({ foreignTmuxOwner, preserveStateFile }) => {
        log(
          foreignTmuxOwner
            ? `session pane replaced externally (${phase}) — detaching local state`
            : `session process died (${phase}) — reaping pane, back to ready`,
        );
        session = null;
        if (!preserveStateFile) persistSession();
      },
    });
  };

  // Pane command: env -i K=V… claude remote-control … as ARGV items — no
  // shell string exists anywhere in this path. Unattended spawns clamp to
  // acceptEdits regardless of configuration: bypassPermissions only ever
  // reaches a session through an interactive click whose consent copy named
  // the mode (server-enforced here, not client logic).
  const buildSpawnCommand = ({ source, useContinue = false, modeOverride = null }) => {
    const unattended = source !== "click";
    const mode = unattended
      ? "acceptEdits"
      : modeOverride ?? configuredPermissionMode();
    const rescueEnv = buildRescueEnv();
    const argv = ["env", "-i"];
    for (const [key, value] of Object.entries(rescueEnv)) {
      argv.push(`${key}=${value}`);
    }
    argv.push("claude", "remote-control", "--name", sessionName);
    if (mode === "acceptEdits") argv.push("--permission-mode", "acceptEdits");
    if (mode === "bypassPermissions") argv.push("--dangerously-skip-permissions");
    if (useContinue) argv.push("-c");
    return { argv, mode };
  };

  const memoryFloorOk = () => {
    if (typeof getResources !== "function") return { ok: true };
    try {
      const sample = getResources();
      const total = sample?.memory?.totalBytes;
      const used = sample?.memory?.usedBytes;
      if (!Number.isFinite(total) || !Number.isFinite(used)) return { ok: true };
      const available = total - used;
      if (available < kMemoryFloorBytes) {
        return {
          ok: false,
          availableMb: Math.round(available / (1024 * 1024)),
        };
      }
      return { ok: true };
    } catch {
      return { ok: true };
    }
  };

  const setError = (code, message, tail) => {
    lastError = {
      code,
      message,
      tailSanitized: tail ? sanitizeText(tail) : null,
      at: nowFn(),
    };
    warnLog(`${code}: ${sanitizeLine(message)}`);
  };

  // Watches a freshly spawned tmux session until the Remote Control URL
  // appears. Generation-guarded end to end: a stop/restart during the wait
  // makes every late completion a no-op.
  const watchForUrl = async (gen, targetSession = session) => {
    const rescueEnv = buildRescueEnv();
    const deadline = nowFn() + intervals.urlDeadlineMs;
    const trustDeadline = nowFn() + 15_000;
    let trustAnswered = false;
    let rcConfirmAnswered = false;
    const detachForeign = () =>
      reapTrackedTmuxSession({
        expectedSession: targetSession,
        gen,
        skipCapture: true,
        onReaped: ({ preserveStateFile }) => {
          log("session pane replaced externally (starting) — detaching local state");
          session = null;
          if (!preserveStateFile) persistSession();
        },
      });
    while (nowFn() < deadline) {
      if (!isActiveSession(targetSession, gen)) return;
      const liveness = await isTmuxSessionAlive(targetSession.panePid);
      if (!isActiveSession(targetSession, gen)) return;
      if (
        liveness.identityMismatch ||
        isForeignPersistedState(
          readStateFile({ filePath: dirs.stateFile, fsModule, logger }),
          targetSession,
        )
      ) {
        const detached = await detachForeign();
        if (detached || !isActiveSession(targetSession, gen)) return;
        await new Promise((r) => setTimeout(r, intervals.urlPollMs));
        continue;
      }
      const buffer = await driver.capturePane({ sessionName, lines: 800, env: rescueEnv });
      if (!isActiveSession(targetSession, gen)) return;
      if (buffer != null) {
        const found = extractRemoteControlUrl(buffer);
        if (found) {
          const { committed, foreignTmuxOwner } = await commitWatchedSessionState({
            expectedSession: targetSession,
            gen,
            commit: () => {
              session.phase = "running";
              session.sessionId = found.sessionId;
              session.sessionUrl = found.sessionUrl;
              lastError = null;
              persistSession();
              log(`running — session ${redactSessionId(found.sessionId)} (${session.spawnedBy}, mode ${session.mode})`);
            },
          });
          if (committed || foreignTmuxOwner || !isActiveSession(targetSession, gen)) return;
          await new Promise((r) => setTimeout(r, intervals.urlPollMs));
          continue;
        }
        if (detectWorkspaceNotTrusted(buffer)) {
          const reaped = await reapTrackedTmuxSession({
            expectedSession: targetSession,
            gen,
            onReaped: ({ foreignTmuxOwner, preserveStateFile }) => {
              if (!foreignTmuxOwner) {
                setError(
                  "workspace_not_trusted",
                  "The claude CLI refused the workspace despite the pre-seeded trust — the .claude.json trust format may have changed in this CLI version.",
                  buffer,
                );
              }
              session = null;
              if (!preserveStateFile) persistSession();
            },
          });
          if (reaped || !isActiveSession(targetSession, gen)) return;
          await new Promise((r) => setTimeout(r, intervals.urlPollMs));
          continue;
        }
        // Answered once: the prompt line stays on screen after the answer,
        // so a seen-flag (not re-detection) is the debounce.
        if (
          !rcConfirmAnswered &&
          liveness.alive &&
          !currentOp &&
          detectRemoteControlConfirm(buffer)
        ) {
          rcConfirmAnswered = true;
          await driver.sendKeys({ sessionName, text: "y", env: rescueEnv });
          if (!isActiveSession(targetSession, gen)) return;
        }
        const gate = detectAuthGateError(buffer);
        if (gate) {
          const reaped = await reapTrackedTmuxSession({
            expectedSession: targetSession,
            gen,
            onReaped: ({ foreignTmuxOwner, preserveStateFile }) => {
              if (!foreignTmuxOwner) {
                setError(
                  gate === "needs_login" ? "needs_login" : gate,
                  gate === "env_conflict"
                    ? "The claude CLI saw an Anthropic API key in its environment — this should be impossible with the rescue env; check for wrapper scripts."
                    : "Remote Control refused to start — the rescue login is missing or the account has no claude.ai subscription.",
                  buffer,
                );
              }
              session = null;
              if (!preserveStateFile) persistSession();
              if (!foreignTmuxOwner) {
                // The auth gate is authoritative: reflect it in the probe memo
                // (fix wave F131). Nulling the memo collapsed the status to
                // "probing" — hiding needs_login/error — until the 60s probe fired.
                probeState = applyAuthGateToProbe(probeState, gate);
              }
            },
          });
          if (reaped || !isActiveSession(targetSession, gen)) return;
          await new Promise((r) => setTimeout(r, intervals.urlPollMs));
          continue;
        }
        if (
          !trustAnswered &&
          liveness.alive &&
          !currentOp &&
          nowFn() < trustDeadline &&
          /trust (?:the files in )?this (?:folder|directory)/i.test(buffer)
        ) {
          trustAnswered = true;
          await driver.sendKeys({ sessionName, text: "1", env: rescueEnv });
          if (!isActiveSession(targetSession, gen)) return;
        }
      }
      if (!liveness.alive) {
        const reaped = await reapTrackedTmuxSession({
          expectedSession: targetSession,
          gen,
          onReaped: ({ foreignTmuxOwner, preserveStateFile }) => {
            if (!foreignTmuxOwner) {
              setError(
                "spawn_failed",
                "The claude process exited before publishing a Remote Control URL.",
                lastExitTail,
              );
            }
            session = null;
            if (!preserveStateFile) persistSession();
          },
        });
        if (reaped || !isActiveSession(targetSession, gen)) return;
        await new Promise((r) => setTimeout(r, intervals.urlPollMs));
        continue;
      }
      await new Promise((r) => setTimeout(r, intervals.urlPollMs));
    }
    if (!isActiveSession(targetSession, gen)) return;
    const buffer = await driver.capturePane({ sessionName, lines: 800, env: rescueEnv });
    if (!isActiveSession(targetSession, gen)) return;
    await commitWatchedSessionState({
      expectedSession: targetSession,
      gen,
      commit: () => {
        setError(
          "url_extract_timeout",
          `No Remote Control URL after ${Math.round(intervals.urlDeadlineMs / 1000)}s — the session is kept for diagnosis (view the output tail, then Stop to retry).`,
          buffer,
        );
        // Deliberately keep the session: the tail endpoint + card viewer read it.
        session.phase = "running_no_url";
        persistSession();
      },
    });
  };

  // Escalating scrollback search so adoption never loads a 50k-line history
  // when the URL sits in the last screen.
  const extractUrlFromScrollback = async () => {
    const rescueEnv = buildRescueEnv();
    for (const lines of [2_000, 10_000, null]) {
      const buffer = await driver.capturePane({ sessionName, lines, env: rescueEnv });
      if (!buffer) return null;
      // Banner-anchored: a live terminal's scrollback carries arbitrary
      // echoed content, so adoption must not trust a bare whole-buffer match.
      const found = extractRemoteControlUrlFromBanner(buffer);
      if (found) return found;
      if (lines === null) return null;
    }
    return null;
  };

  // Adopt a live session (boot, or a click racing an existing spawn). Trusts
  // the persisted URL only when the live pane matches the recorded identity
  // (pane PID) — otherwise re-extracts from scrollback so a scrolled-out URL
  // cannot strand a live session, and a REPLACED session cannot serve a stale
  // URL.
  const adoptSession = async ({ gen }) => {
    const persisted = readStateFile({ filePath: dirs.stateFile, fsModule, logger });
    const rescueEnv = buildRescueEnv();
    const { alive } = await driver.hasSession({ sessionName, env: rescueEnv });
    if (!alive) {
      if (persisted) clearStateFile({ filePath: dirs.stateFile, fsModule });
      return false;
    }
    const info = await driver.listPaneInfo({
      sessionName,
      env: rescueEnv,
      panePid: persisted?.panePid ?? null,
    });
    if (!info || info.paneDead || !panePidAlive(info.panePid)) {
      log("found a dead rescue pane — capturing tail and reaping");
      await reapDeadTmuxSession().catch(() => {});
      if (persisted) clearStateFile({ filePath: dirs.stateFile, fsModule });
      return false;
    }
    const identityMatches =
      persisted?.panePid && info.panePid && persisted.panePid === info.panePid;
    let sessionId = identityMatches ? persisted.sessionId : null;
    let sessionUrl = identityMatches ? persisted.sessionUrl : null;
    if (!sessionUrl) {
      const found = await extractUrlFromScrollback();
      if (found) {
        sessionId = found.sessionId;
        sessionUrl = found.sessionUrl;
      }
    }
    // AlphaClaw restarted while the pane was still waiting for its Remote
    // Control URL (fix wave F134): the pane is alive and identity-matched, and
    // the URL budget has not elapsed — resume the watcher instead of marking
    // a healthy session adopted_without_url.
    const resumeUrlWait =
      !sessionUrl &&
      identityMatches &&
      persisted?.phase === "starting" &&
      nowFn() - Number(persisted?.startedAt || 0) < intervals.urlDeadlineMs;
    session = {
      phase: sessionUrl ? "running" : resumeUrlWait ? "starting" : "running_no_url",
      hosting: "tmux",
      mode: identityMatches ? persisted.mode || null : null,
      cwd: identityMatches ? persisted.cwd || null : null,
      spawnedBy: identityMatches ? persisted.spawnedBy || "adopted" : "adopted",
      startedAt: identityMatches ? persisted.startedAt || nowFn() : nowFn(),
      contextKey: identityMatches ? normalizeFingerprint(persisted.contextKey) : null,
      generation: gen,
      sessionId,
      sessionUrl,
      // Link continuity across AlphaClaw reboots of a still-live session —
      // but never trust a tampered/truncated state-file value: shape-validate
      // or rotate. Pre-feature state (no linkToken) also lands here: one-time
      // rotation at upgrade.
      linkToken:
        identityMatches && kLinkTokenPattern.test(persisted.linkToken || "")
          ? persisted.linkToken
          : mintLinkToken(),
      panePid: info.panePid,
      warnings: [],
    };
    if (resumeUrlWait) {
      lastError = null;
      log(`adopted a rescue session still waiting for its URL (pane ${info.panePid}) — resuming the watcher`);
      persistSession();
      watchForUrl(gen, session).catch((error) => log(`url watcher (resumed) failed: ${error?.message || error}`));
      return true;
    }
    if (!sessionUrl) {
      const buffer = await driver.capturePane({ sessionName, lines: 800, env: rescueEnv });
      setError(
        "adopted_without_url",
        "A live rescue session was adopted but its URL is not recoverable — stop and restart it.",
        buffer,
      );
    } else {
      lastError = null;
      log(`adopted live session ${redactSessionId(sessionId)} (pane ${info.panePid})`);
    }
    persistSession();
    return true;
  };

  const spawnTmuxSession = async ({ gen, source, useContinue, modeOverride = null, contextKey = null }) => {
    const rescueEnv = buildRescueEnv();
    const { argv, mode } = buildSpawnCommand({ source, useContinue, modeOverride });
    const cwd = configuredCwd();
    try {
      fsModule.mkdirSync(cwd, { recursive: true, mode: 0o700 });
    } catch {}
    ensureWorkspaceTrust(cwd);
    let created = await driver.newSession({
      sessionName,
      cwd,
      commandArgv: argv,
      env: rescueEnv,
    });
    if (
      created.code !== 0 &&
      /error connecting|no such file or directory/i.test(created.stderr || "")
    ) {
      // Stale socket inode after a crash/OOM: unlink and retry exactly once.
      try {
        fsModule.rmSync(dirs.socket, { force: true });
      } catch {}
      created = await driver.newSession({
        sessionName,
        cwd,
        commandArgv: argv,
        env: rescueEnv,
      });
    }
    if (created.code !== 0) {
      setError(
        "spawn_failed",
        `tmux could not start the rescue session: ${sanitizeLine(created.stderr || created.error?.message || "unknown error")}`,
        created.stderr,
      );
      return false;
    }
    const info = await driver.listPaneInfo({ sessionName, env: rescueEnv });
    session = {
      phase: "starting",
      hosting: "tmux",
      mode,
      cwd,
      spawnedBy: source,
      startedAt: nowFn(),
      generation: gen,
      sessionId: null,
      sessionUrl: null,
      linkToken: mintLinkToken(),
      panePid: info?.panePid || null,
      contextKey,
      warnings: [],
    };
    lastError = null;
    persistSession();
    log(`spawned (${source}, mode ${mode}, cwd ${cwd}, pane ${info?.panePid ?? "?"})`);
    watchForUrl(gen, session).catch((error) => warnLog(`url watcher failed: ${error?.message}`));
    return true;
  };

  // script(1) hosting: the degraded mode for boxes without tmux. The child is
  // OURS (dies with AlphaClaw — the card says so); output accumulates in an
  // in-process ring buffer standing in for capture-pane.
  const spawnScriptSession = async ({ gen, source, modeOverride = null, contextKey = null }) => {
    const { argv, mode } = buildSpawnCommand({ source, useContinue: false, modeOverride });
    const cwd = configuredCwd();
    try {
      fsModule.mkdirSync(cwd, { recursive: true, mode: 0o700 });
    } catch {}
    ensureWorkspaceTrust(cwd);
    let proc;
    try {
      proc = spawnInPty(argv, { cwd, env: buildRescueEnv(), spawnImpl });
    } catch (error) {
      setError("spawn_failed", `script(1) spawn failed: ${error?.message}`, null);
      return false;
    }
    session = {
      phase: "starting",
      hosting: "script",
      mode,
      cwd,
      spawnedBy: source,
      startedAt: nowFn(),
      generation: gen,
      sessionId: null,
      sessionUrl: null,
      linkToken: mintLinkToken(),
      panePid: proc.pid || null,
      contextKey,
      proc,
      buffer: "",
      warnings: ["degraded: script hosting does not survive AlphaClaw restarts"],
    };
    lastError = null;
    const append = (chunk) => {
      if (!session || session.generation !== gen) return;
      session.buffer = (session.buffer + String(chunk)).slice(-kPtyBufferMaxChars);
    };
    proc.stdout?.setEncoding("utf8");
    proc.stderr?.setEncoding("utf8");
    proc.stdout?.on("data", append);
    proc.stderr?.on("data", append);
    proc.on("error", (error) => {
      if (!session || session.generation !== gen) return;
      setError("spawn_failed", `script(1) child failed: ${error?.message}`, session?.buffer);
      session = null;
      persistSession();
    });
    proc.on("exit", () => {
      if (session?.generation !== gen) return;
      lastExitTail = sanitizeText(session.buffer || "");
      if (session.phase === "starting") {
        setError("spawn_failed", "The claude process exited before publishing a Remote Control URL.", session.buffer);
      } else {
        log("script-hosted session exited — back to ready");
      }
      session = null;
      persistSession();
    });
    persistSession();
    const deadline = nowFn() + intervals.urlDeadlineMs;
    const trustDeadline = nowFn() + 15_000;
    let rcConfirmAnswered = false;
    let trustAnswered = false;
    const poll = async () => {
      while (nowFn() < deadline) {
        if (!session || session.generation !== gen) return;
        const found = extractRemoteControlUrl(session.buffer);
        if (found) {
          session.phase = "running";
          session.sessionId = found.sessionId;
          session.sessionUrl = found.sessionUrl;
          persistSession();
          log(`running — session ${redactSessionId(found.sessionId)} (script hosting)`);
          return;
        }
        if (!rcConfirmAnswered && detectRemoteControlConfirm(session.buffer)) {
          rcConfirmAnswered = true;
          try {
            session.proc?.stdin?.write("y\n");
          } catch {}
        }
        const gate = detectAuthGateError(session.buffer);
        if (gate) {
          setError(gate === "needs_login" ? "needs_login" : gate, "Remote Control refused to start.", session.buffer);
          killChild(session.proc);
          session = null;
          persistSession();
          probeState = applyAuthGateToProbe(probeState, gate);
          return;
        }
        // One-shot + deadline, mirroring the tmux watcher: the prompt text
        // never leaves an append-only buffer, so re-detection would keep
        // typing "1" into the live session's stdin forever.
        if (
          !trustAnswered &&
          nowFn() < trustDeadline &&
          detectTrustPrompt(session.buffer)
        ) {
          trustAnswered = true;
          try {
            session.proc?.stdin?.write("1\n");
          } catch {}
        }
        await new Promise((r) => setTimeout(r, intervals.urlPollMs));
      }
      if (!session || session.generation !== gen) return;
      setError("url_extract_timeout", "No Remote Control URL — session kept for diagnosis.", session.buffer);
      session.phase = "running_no_url";
      persistSession();
    };
    poll().catch((error) => warnLog(`script url watcher failed: ${error?.message}`));
    log(`spawned (${source}, mode ${mode}, script hosting)`);
    return true;
  };

  // ----------------------------------------------------------- public ops --
  const startSession = async ({
    confirmed = false,
    source = "click",
    consentedMode = null,
    // #76 B4: the incident hook's crash fingerprint; persisted on the session
    // so a later boot of the same incident appends instead of re-spawning.
    contextKey = null,
  } = {}) => {
    if (!isEnabled()) return { ok: false, code: "disabled", message: "Local rescue sessions are disabled (CLAUDE_CODE_LOCAL_ENABLED)." };
    const probes = await refreshProbes();
    if (probes?.installed === false) {
      return { ok: false, code: "not_installed", message: "The claude CLI is not installed on this box — npm install -g @anthropic-ai/claude-code." };
    }
    if (login) return { ok: false, code: "login_in_progress", message: "Finish (or cancel) the Claude login first." };
    if (probes?.loggedIn === false) {
      return { ok: false, code: "needs_login", message: "Log in to Claude on the Watchdog page first (one-time)." };
    }
    if (source === "click" && confirmed !== true) {
      return { ok: false, code: "confirm_required", message: "Confirmation required before the first local session.", permissionMode: configuredPermissionMode(), cwd: configuredCwd() };
    }
    // Server-verified consent mode (TOCTOU guard): capture the mode ONCE at
    // validation and thread it to the spawn — never re-read it after awaits
    // (a hot .env reload between here and the tmux call must not upgrade the
    // session's mode past what was confirmed).
    const validatedMode = configuredPermissionMode();
    if (source === "click" && consentedMode != null && consentedMode !== validatedMode) {
      return {
        ok: false,
        code: "confirm_required",
        message: "The permission mode changed since you confirmed — confirm again.",
        permissionMode: validatedMode,
        cwd: configuredCwd(),
      };
    }
    // The no-prompt mode is never granted on an unnamed consent: a caller
    // that omits the mode assertion cannot ride into bypassPermissions.
    if (source === "click" && consentedMode == null && validatedMode === "bypassPermissions") {
      return {
        ok: false,
        code: "confirm_required",
        message: "bypassPermissions requires a confirmation that names the mode — confirm again.",
        permissionMode: validatedMode,
        cwd: configuredCwd(),
      };
    }
    if (source !== "click") {
      const floor = memoryFloorOk();
      if (!floor.ok) {
        warnLog(`unattended spawn skipped — ${floor.availableMb}MB available is under the floor`);
        return { ok: false, code: "memory_floor", message: `Skipped: only ${floor.availableMb}MB memory available.` };
      }
    }
    return runExclusive("start", async ({ generation: gen }) => {
      if (session?.phase === "running" && session.sessionUrl) {
        const liveness = session.hosting === "tmux" ? await isTmuxSessionAlive() : { alive: true };
        if (liveness.alive) {
          // Idempotent start returns the EXISTING wrapper link — a no-op
          // start is not a restart and must not rotate the token.
          return { ok: true, status: "running", sessionId: session.sessionId, sessionUrl: rescueLinkPath() };
        }
        await reapDeadTmuxSession().catch(() => {});
        session = null;
        persistSession();
      }
      if (session?.phase === "starting") {
        return { ok: true, status: "starting" };
      }
      // A retained failed session (url_extract_timeout diagnosis) never gets
      // re-adopted into a retry: kill first, then spawn fresh (its tail is
      // already persisted via lastError).
      if (session?.phase === "running_no_url") {
        if (session.hosting === "tmux") await reapDeadTmuxSession().catch(() => {});
        else {
          killChild(session.proc);
        }
        session = null;
        persistSession();
      }
      ensureDirs();
      if (probes?.tmuxOk) {
        const adopted = await adoptSession({ gen });
        if (adopted) {
          if (session?.sessionUrl) {
            return { ok: true, status: "running", sessionId: session.sessionId, sessionUrl: rescueLinkPath() };
          }
          return { ok: false, code: "adopted_without_url", message: lastError?.message || "Adopted a session without a recoverable URL — stop and retry." };
        }
        const spawned = await spawnTmuxSession({
          gen,
          source,
          useContinue: source === "autostart",
          modeOverride: validatedMode,
          contextKey: normalizeFingerprint(contextKey),
        });
        if (!spawned) return { ok: false, code: lastError?.code || "spawn_failed", message: lastError?.message };
        return { ok: true, status: "starting" };
      }
      if (hasScriptCommandImpl()) {
        const spawned = await spawnScriptSession({
          gen,
          source,
          modeOverride: validatedMode,
          contextKey: normalizeFingerprint(contextKey),
        });
        if (!spawned) return { ok: false, code: lastError?.code || "spawn_failed", message: lastError?.message };
        return { ok: true, status: "starting" };
      }
      setError("hosting_unavailable", "Neither tmux nor script(1) is available — install tmux to host rescue sessions.", null);
      return { ok: false, code: "hosting_unavailable", message: lastError.message };
    });
  };

  const stopSession = async () =>
    runExclusive("stop", async () => {
      stopping = true;
      try {
        if (session?.hosting === "script") {
          killChild(session.proc);
        } else {
          // A failed kill must NOT report success and clear state — that
          // leaves an undiscoverable live remote shell behind a UI that says
          // "stopped". Keep the session tracked and surface the failure.
          const killed = await driver.killSession({ sessionName, env: buildRescueEnv() });
          if (!killed.ok) {
            setError(
              "stop_failed",
              "tmux could not stop the rescue session — it may still be running. Retry, or attach and exit it manually.",
              killed.result?.stderr,
            );
            return { ok: false, code: "stop_failed", message: lastError.message };
          }
        }
        session = null;
        lastError = null;
        persistSession();
        log("stopped");
        return { ok: true };
      } finally {
        stopping = false;
      }
    });

  // ------------------------------------------------------------- login -----
  const watchLogin = async (gen) => {
    const deadline = nowFn() + intervals.loginTtlMs;
    // Force-probing spawns two claude CLI boots — throttled well below the
    // 250ms poll cadence so a code the failure detector misses cannot turn
    // the 10-minute TTL into continuous subprocess churn.
    const kVerifyProbeMinIntervalMs = 3_000;
    let lastVerifyProbeAt = 0;
    while (nowFn() < deadline) {
      if (!login || login.generation !== gen) return;
      const buffer = login.buffer;
      if (!login.oauthUrl) {
        const url = extractOauthUrl(buffer);
        if (url) {
          login.oauthUrl = url;
          login.phase = "awaiting_code";
          log("login: OAuth URL surfaced to the UI");
        }
      }
      if (
        (login.phase === "verifying" || detectLoginSuccess(buffer)) &&
        nowFn() - lastVerifyProbeAt >= kVerifyProbeMinIntervalMs
      ) {
        lastVerifyProbeAt = nowFn();
        const probes = await refreshProbes({ force: true });
        if (!login || login.generation !== gen) return;
        if (probes?.loggedIn) {
          killChild(login.proc);
          login = null;
          lastLogin = { phase: "success" };
          log("login: verified via claude auth status");
          return;
        }
      }
      if (detectLoginFailure(buffer)) {
        const tail = sanitizeText(buffer);
        killChild(login.proc);
        login = null;
        lastLogin = { phase: "failed", error: "The CLI rejected the login code.", tailSanitized: tail };
        warnLog("login: failed (CLI rejected the code)");
        return;
      }
      if (login.exited) {
        // Child gone without a detected verdict: auth status decides.
        const probes = await refreshProbes({ force: true });
        if (!login || login.generation !== gen) return;
        const tail = sanitizeText(login.buffer);
        const succeeded = probes?.loggedIn === true;
        login = null;
        lastLogin = succeeded
          ? { phase: "success" }
          : { phase: "failed", error: "The login process exited before completing.", tailSanitized: tail };
        log(`login: process exited — ${succeeded ? "verified logged in" : "not logged in"}`);
        return;
      }
      await new Promise((r) => setTimeout(r, intervals.loginPollMs));
    }
    if (!login || login.generation !== gen) return;
    const tail = sanitizeText(login.buffer);
    killChild(login.proc);
    login = null;
    lastLogin = { phase: "failed", error: "Login timed out after 10 minutes.", tailSanitized: tail };
    warnLog("login: timed out");
  };

  const startLogin = async () => {
    if (!isEnabled()) return { ok: false, code: "disabled", message: "Local rescue sessions are disabled." };
    const probes = await refreshProbes({ force: true });
    if (probes?.installed === false) {
      return { ok: false, code: "not_installed", message: "The claude CLI is not installed on this box." };
    }
    if (probes?.loggedIn === true) return { ok: false, code: "already_logged_in", message: "Already logged in." };
    if (login) return { ok: false, code: "login_in_progress", message: "A login is already in progress." };
    return runExclusive("login", async ({ generation: gen }) => {
      ensureDirs();
      let proc;
      try {
        // script(1) directly (not tmux): the OAuth URL and the pasted code
        // stay in THIS process's memory, never in tmux server scrollback.
        proc = spawnInPty(["claude", "auth", "login"], {
          cwd: dirs.home,
          env: buildRescueEnv(),
          spawnImpl,
        });
      } catch (error) {
        return { ok: false, code: "spawn_failed", message: `Could not start the login: ${error?.message}` };
      }
      login = {
        phase: "starting",
        proc,
        buffer: "",
        oauthUrl: null,
        startedAt: nowFn(),
        generation: gen,
        exited: false,
      };
      lastLogin = null;
      const append = (chunk) => {
        if (!login || login.generation !== gen) return;
        login.buffer = (login.buffer + String(chunk)).slice(-kPtyBufferMaxChars);
      };
      proc.stdout?.setEncoding("utf8");
      proc.stderr?.setEncoding("utf8");
      proc.stdout?.on("data", append);
      proc.stderr?.on("data", append);
      proc.on("error", () => {
        if (login?.generation === gen) login.exited = true;
      });
      proc.on("exit", () => {
        if (login?.generation === gen) login.exited = true;
      });
      watchLogin(gen).catch((error) => warnLog(`login watcher failed: ${error?.message}`));
      log("login: started");
      return { ok: true, status: "starting" };
    });
  };

  const submitLoginCode = async ({ code } = {}) => {
    const trimmed = String(code ?? "").trim();
    if (!trimmed) return { ok: false, code: "empty_code", message: "Paste the code from claude.ai." };
    if (trimmed.length > kLoginCodeMaxChars || /[^\x20-\x7e]/.test(trimmed)) {
      return { ok: false, code: "invalid_code", message: "That does not look like a login code." };
    }
    if (!login || !login.proc) {
      return { ok: false, code: "no_login_in_progress", message: "Start the login first." };
    }
    // The code is a short-lived credential: redact it from every tail and
    // log line for the rest of this process's life.
    loginCodeSecrets.push(trimmed);
    if (loginCodeSecrets.length > 8) loginCodeSecrets = loginCodeSecrets.slice(-8);
    try {
      login.proc.stdin?.write(`${trimmed}\n`);
    } catch (error) {
      return { ok: false, code: "write_failed", message: `Could not hand the code to the CLI: ${error?.message}` };
    }
    login.phase = "verifying";
    log("login: code submitted, verifying");
    return { ok: true, status: "verifying" };
  };

  const cancelLogin = async () => {
    if (!login) return { ok: true };
    killChild(login.proc);
    login = null;
    lastLogin = null;
    log("login: cancelled");
    return { ok: true };
  };

  const logout = async () => {
    if (session) {
      return { ok: false, code: "session_running", message: "Stop the rescue session before logging out." };
    }
    // An in-flight login would recreate the credential right after a
    // "logged out" response — finish or cancel it first.
    if (login) {
      return { ok: false, code: "login_in_progress", message: "Cancel the login in progress first." };
    }
    return runExclusive("logout", async () => {
      // Boot window: a live tmux session may exist before adoption ran —
      // in-memory state alone must not green-light credential removal under
      // a running session.
      const { alive } = await driver
        .hasSession({ sessionName, env: buildRescueEnv() })
        .catch(() => ({ alive: false }));
      if (alive || session) {
        return { ok: false, code: "session_running", message: "Stop the rescue session before logging out." };
      }
      const credentialsPath = path.join(dirs.home, ".claude", ".credentials.json");
      try {
        fsModule.rmSync(credentialsPath, { force: true });
      } catch {}
      // Verify, don't assume: an EACCES-swallowed rm must not report the
      // credential as removed.
      if (fsModule.existsSync(credentialsPath)) {
        return {
          ok: false,
          code: "logout_failed",
          message: "The credential file could not be removed — check permissions on the rescue home.",
        };
      }
      probeState = null;
      await refreshProbes({ force: true }).catch(() => {});
      log("logged out (credentials removed)");
      return { ok: true };
    });
  };

  // ------------------------------------------------------- incident hook ---
  // #76 B4 — the evidence the session opens on. Everything lands in the
  // MANAGED workspace (dirs.workspace, the directory this service created):
  // an operator-chosen CLAUDE_CODE_LOCAL_CWD is never written to, so a session
  // running there learns about the bundle only through the notification line.
  // Each seam is optional and any throw degrades to "that input is missing";
  // the writers themselves are fail-open, so this never throws into the hook.
  const evidenceWorkspace = () => ({ workspace: dirs.workspace });
  const readEvidence = (name) => {
    const fn = incidentEvidence?.[name];
    if (typeof fn !== "function") return null;
    try {
      return fn();
    } catch (error) {
      warnLog(`incident evidence ${name} failed: ${error?.message || error}`);
      return null;
    }
  };
  const collectDiagnoseMarkdown = async () => {
    const fn = incidentEvidence?.collectDiagnoseMarkdown;
    if (typeof fn !== "function") return null;
    try {
      const text = await fn();
      return typeof text === "string" ? text : null;
    } catch (error) {
      warnLog(`incident evidence collectDiagnoseMarkdown failed: ${error?.message || error}`);
      return null;
    }
  };
  const buildRedactor = () => {
    const redact = readEvidence("buildRedactor");
    return typeof redact === "function" ? redact : null;
  };
  const noteEvidence = (incidentId, result) => {
    if (!result?.ok) return;
    lastEvidence = {
      incidentId,
      path: result.path,
      fileName: path.basename(result.path),
      appended: result.appended === true,
      at: nowFn(),
    };
    log(
      `incident bundle ${result.appended ? "appended" : "written"}: ${result.path} (${result.bytes} bytes${result.dropped?.length ? `, dropped ${result.dropped.join(", ")}` : ""}${result.truncated ? ", truncated" : ""})`,
    );
  };

  // Writes (or grows) INCIDENT-<id>.md for one incident event.
  //   live + same fingerprint → appendBootReport (the gateway restarted mid-
  //                             incident; the newest boot report is the news)
  //   otherwise               → managed CLAUDE.md + a full bundle (fresh, or a
  //                             `## Boot <n>` section when the file exists)
  // Returns the writer's envelope or null when nothing keyed a bundle.
  const recordIncidentEvidence = async (context, { fingerprint, live }) => {
    const incidentId = context.incidentId ?? null;
    if (incidentId === null || incidentId === undefined) return null;
    const redact = buildRedactor();
    const bootReports = readEvidence("readBootReports");
    const sameContext =
      live && fingerprint !== null && session?.contextKey === fingerprint;
    // Every write (an append too) carries a fresh, time-labelled diagnose:
    // the bundle's earlier copy is frozen at ITS write.
    const diagnoseMarkdown = await collectDiagnoseMarkdown();
    if (sameContext) {
      const bundlePath = path.join(dirs.workspace, incidentBundleFileName(incidentId));
      const appended = appendBootReport({
        path: bundlePath,
        bootReport: bootReports?.current ?? bootReports ?? null,
        diagnoseMarkdown,
        fingerprint,
        fsModule,
        nowFn,
        redact,
        logger,
      });
      if (appended.ok) {
        noteEvidence(incidentId, appended);
        return appended;
      }
      if (appended.error !== "bundle_missing") return appended;
      // The session outlived its bundle (a new incident id, a cleaned
      // workspace): fall through to a full write under this incident's name.
    }
    writeManagedClaudeMd({ dirs: evidenceWorkspace(), fsModule, logger });
    const operatorPrompt = composeOperatorPrompt({
      incidentId,
      kind: context.kind ?? null,
      eventType: context.eventType ?? null,
      cause: context.cause ?? context.crash?.cause ?? null,
      suspectedCause: context.suspectedCause ?? null,
      corroborated: context.corroborated ?? null,
      fingerprint,
      versions: context.versions ?? null,
      plan: context.plan ?? null,
      exit: context.exit ?? context.crash ?? null,
    });
    const written = writeIncidentBundle({
      incidentId,
      fingerprint,
      bootReports,
      diagnoseMarkdown,
      operatorPrompt,
      stderrLines: context.stderrLines ?? null,
      crash: context.crash ?? null,
      dirs: evidenceWorkspace(),
      fsModule,
      nowFn,
      redact,
      logger,
    });
    noteEvidence(incidentId, written);
    if (written.ok && live && session && fingerprint !== null && session.contextKey !== fingerprint) {
      // The live session now has this incident's evidence: re-key it so the
      // next boot of the SAME crash appends instead of rewriting.
      session.contextKey = fingerprint;
      persistSession();
    }
    return written;
  };

  // Fire-and-forget from the watchdog incident tracker: must NEVER affect
  // incident processing (own catch, one log line) and never queue behind a
  // held mutex (skip is the correct behavior mid-operation). Order matters:
  // the bundle is written BEFORE startSession so the session's first read is
  // the evidence; a live session is never typed into (Codex 13) — the file
  // grows and the notification line says so.
  const ensureForIncident = (context = {}) => {
    (async () => {
      if (!isEnabled() || !isSpawnOnIncident()) return;
      const fingerprint = normalizeFingerprint(context.fingerprint);
      const live = session?.phase === "running" || session?.phase === "starting";
      const pending = evidenceQueue.then(() =>
        recordIncidentEvidence(context, { fingerprint, live }).catch((error) => {
          warnLog(`incident evidence failed: ${error?.message || error}`);
          return null;
        }),
      );
      evidenceQueue = pending.then(() => undefined);
      await pending;
      if (live) return;
      if (currentOp) return;
      const probes = probeState || (await refreshProbes().catch(() => null));
      if (!probes?.loggedIn) return;
      // A session that came up while the evidence was being collected is the
      // idempotent-start case: startSession returns it without a respawn.
      const label = context.incidentId ? `incident:${context.incidentId}` : "incident";
      const result = await startSession({ source: label, contextKey: fingerprint });
      if (!result.ok && result.code !== "busy") {
        warnLog(`incident spawn skipped (${result.code})`);
      }
    })().catch((error) => {
      warnLog(`incident spawn failed: ${error?.message}`);
    });
  };

  // Read-only consult for the watchdog's notification composition: a line
  // only when the URL already exists (a cold spawn takes ~15-30s; the open
  // notification goes out without it, no follow-up — the URL lives on the
  // card and in the operator's claude.ai session list).
  //
  // Carries the revocable wrapper link when a public base URL is configured.
  // With NO resolvable base, fall back to the RAW claude.ai URL + a config
  // hint: a http://localhost:<port>/rescue/… link in a Telegram message
  // resolves to the operator's own phone — a DEAD rescue link, strictly worse
  // than the raw URL. Rescue reachability beats revocability.
  //
  // #76 B4 / Codex 13: the incident bundle's ONLY pointer. The file name when
  // the session runs in the managed workspace (its CLAUDE.md already says
  // "read the newest INCIDENT-*.md"); the absolute path when an operator-chosen
  // cwd means the session cannot find it on its own. Backticks for the same
  // Telegram legacy-Markdown reason as the env-var hint below.
  const evidencePointer = () => {
    if (!lastEvidence) return "";
    const inWorkspace = !session?.cwd || session.cwd === dirs.workspace;
    const shown = inWorkspace ? lastEvidence.fileName : lastEvidence.path;
    return ` · Evidence: \`${shown}\`${lastEvidence.appended ? " (updated)" : ""}`;
  };
  const getNotificationLine = () => {
    if (session?.phase === "running" && session.sessionUrl) {
      const base = externalBaseUrl();
      const linkPath = rescueLinkPath();
      if (base && linkPath) {
        return `🛟 Rescue session: ${base}${linkPath}${evidencePointer()}`;
      }
      // Backticks: the line rides Telegram legacy-Markdown sends, where bare
      // underscores pair into italics and would mangle the env-var name.
      return `🛟 Rescue session: ${session.sessionUrl} (set \`ALPHACLAW_SETUP_URL\` for revocable rescue links)${evidencePointer()}`;
    }
    return null;
  };

  // -------------------------------------------------------------- status ---
  // Ordered guard table, evaluated top-down (kept as data so the derivation
  // is testable row by row instead of nested if/else).
  const kStateGuards = [
    [() => !probeState, "probing"],
    [() => !isEnabled(), "disabled"],
    [() => probeState?.installed === false, "not_installed"],
    [() => Boolean(login), "login_in_progress"],
    [() => probeState?.loggedIn === false, "needs_login"],
    [() => stopping, "stopping"],
    [() => session?.phase === "starting", "starting"],
    [() => session?.phase === "running" && Boolean(session.sessionUrl), "running"],
    [() => session?.phase === "running_no_url", "error"],
    [() => Boolean(lastError), "error"],
    [() => true, "ready"],
  ];

  const getStatusSnapshot = () => {
    const state = kStateGuards.find(([guard]) => {
      try {
        return guard();
      } catch {
        return false;
      }
    })[1];
    const warnings = [];
    if (probeState?.versionWarning) warnings.push(probeState.versionWarning);
    if (probeState && probeState.tmuxOk === false) {
      warnings.push("tmux is not installed — sessions use script(1) hosting and die with AlphaClaw");
    }
    if (session?.warnings?.length) warnings.push(...session.warnings);
    if (!isEnabled() && session) {
      warnings.push("Local rescue is disabled but a session is still live — stop it from this card.");
    }
    const snapshot = {
      enabled: isEnabled(),
      state,
      hosting: session?.hosting || (probeState?.tmuxOk ? "tmux" : probeState ? "script" : null),
      claudeVersion: probeState?.claudeVersion || null,
      sessionName,
      // BOUNDARY: snapshot.sessionUrl is the revocable wrapper PATH
      // (/rescue/<token>, absolutized route-side) — session.sessionUrl (the
      // raw claude.ai URL) must never cross the API boundary. The
      // /^\/rescue\// test pins are the tripwire.
      sessionUrl: state === "running" ? rescueLinkPath() : null,
      sessionId: state === "running" ? session.sessionId : null,
      permissionMode: configuredPermissionMode(),
      livePermissionMode: session?.mode || null,
      autostart: isAutostart(),
      spawnOnIncident: isSpawnOnIncident(),
      cwd: session?.cwd || configuredCwd(),
      startedAt: session?.startedAt || null,
      spawnedBy: session?.spawnedBy || null,
      socketPath: dirs.socket,
      warnings,
      freshAt: probeState?.at || null,
    };
    if (login || lastLogin) {
      snapshot.login = login
        ? { phase: login.phase, oauthUrl: login.oauthUrl }
        : { phase: lastLogin.phase, error: lastLogin.error || null };
    }
    if (state === "error" && lastError) {
      snapshot.error = {
        code: lastError.code,
        message: lastError.message,
        tailSanitized: lastError.tailSanitized,
      };
    }
    return snapshot;
  };

  const getTail = async ({ source = "session" } = {}) => {
    if (source === "login") {
      const buffer = login?.buffer || lastLogin?.tailSanitized || "";
      if (!buffer) return { ok: false, code: "no_buffer" };
      return { ok: true, source, tail: login ? sanitizeText(buffer) : buffer };
    }
    if (session?.hosting === "script") {
      return { ok: true, source, tail: sanitizeText(session.buffer || "") };
    }
    if (session?.hosting === "tmux") {
      const buffer = await driver.capturePane({ sessionName, lines: 400, env: buildRescueEnv() });
      if (buffer != null) return { ok: true, source, tail: sanitizeText(buffer) };
    }
    if (lastError?.tailSanitized) return { ok: true, source, tail: lastError.tailSanitized };
    if (lastExitTail) return { ok: true, source, tail: lastExitTail };
    return { ok: false, code: "no_buffer" };
  };

  // ---------------------------------------------------------------- boot ---
  const reconcileOnBoot = () => {
    (async () => {
      await refreshProbes({ force: true });
      // Adoption runs even when the feature is disabled (fix wave F135): it
      // spawns nothing, and a still-live rescue session after an AlphaClaw
      // restart must stay visible (warning, Stop, working /rescue link) —
      // "disabling never kills a live session" is the documented contract.
      const adopted = await runExclusive("boot-reconcile", async ({ generation: gen }) => {
        if (!probeState?.tmuxOk) return false;
        return adoptSession({ gen });
      });
      if (adopted === true) return;
      if (!isEnabled()) return;
      if (
        isAutostart() &&
        probeState?.installed &&
        probeState?.loggedIn &&
        !session
      ) {
        const result = await startSession({ source: "autostart" });
        if (!result.ok && result.code !== "busy") {
          warnLog(`autostart skipped (${result.code})`);
        }
      }
    })()
      .catch((error) => warnLog(`boot reconcile failed: ${error?.message}`))
      .finally(() => {
        if (disposed) return;
        probeTimer = setInterval(() => {
          refreshProbes().catch(() => {});
        }, intervals.probeMs);
        probeTimer.unref?.();
      });
  };

  const dispose = () => {
    disposed = true;
    if (probeTimer) clearInterval(probeTimer);
    probeTimer = null;
    killChild(login?.proc);
    login = null;
    // Script-hosted children die with us anyway (pipe lifetime) — reap
    // cleanly; tmux sessions are deliberately left running (that is the
    // feature).
    if (session?.hosting === "script") {
      killChild(session.proc);
    }
  };

  return {
    startSession,
    stopSession,
    startLogin,
    submitLoginCode,
    cancelLogin,
    logout,
    getStatusSnapshot,
    getTail,
    ensureForIncident,
    getNotificationLine,
    resolveRescueRedirect,
    // Validated public origin (configured base, origin-only, http/https) for
    // callers that absolutize the rescue link — preferred over request-header
    // origins so a token-bearing link never trusts X-Forwarded-Host alone.
    getExternalBaseOrigin: externalBaseUrl,
    checkSessionLiveness,
    reconcileOnBoot,
    refreshProbes,
    dispose,
    // exposed for tests
    _internals: { buildRescueEnv, buildSpawnCommand, sanitizeText, timingSafeTokenEqual },
  };
};

module.exports = { createClaudeCodeLocalService, composeOperatorPrompt };
