const { execFile } = require("child_process");
const fs = require("fs");
const path = require("path");
const { OPENCLAW_DIR, kRootDir } = require("./constants");
const { resolveOpenclawChildConfigPath } = require("./openclaw-config-path");
const { redactSecretText } = require("./utils/redact");

// Opt-in deployment-env-only executable hook invoked when a signed-in human
// grants or revokes Telegram group chat consent. Modeled on
// ALPHACLAW_GATEWAY_PRELAUNCH_HOOK:
//   - absolute, canonical, non-symlink regular file outside rootDir & OPENCLAW_DIR
//   - root-owned (uid 0), executable (mode & 0o111), not group/world-writable
//   - opened O_NOFOLLOW and pinned by fd (/proc/<pid>/fd/<fd> on Linux)
//   - invoked via execFile (never a shell) with minimal fixed env and bounded timeout
//   - receives the version-1 JSON consent envelope on stdin
//   - never logs envelope.people or any env value
const kTelegramHostConsentHookEnvKey = "ALPHACLAW_TELEGRAM_HOST_CONSENT_HOOK";
const kHostConsentHookSafePath = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
const kDefaultHostConsentTimeoutMs = 15_000;
const kDefaultHostConsentGraceMs = 2_000;
const kHostConsentMaxBuffer = 256 * 1024;
const kConsentEnvelopeVersion = 1;
const kConsentEnvelopeKind = "telegram.group.consent";
const kConsentScopeChatOnly = "chat-only";
const kGroupIdPattern = /^-\d{5,20}$/;
const kUserIdPattern = /^\d{1,20}$/;

const kNoHostHookHumanStep =
  "No host consent hook is connected; approve this group in your host's access policy before these people can talk to the bot.";
const kHostConsentPendingHumanStep =
  "This group has not been granted in the host's access policy yet; approve it again to notify the host.";
const kHostApprovedNotToldHumanStep =
  "The host consent hook is only told about Trusted people, so the host's access policy was not told about this group; approve this group in your host's access policy, or choose Trusted and pick people.";
const kHostRevokePendingHumanStep =
  "The host could not be told that this group is blocked, so its access policy may still list people for it. Block the group again to retry, or remove the group in the host's access policy.";

class HostConsentHookError extends Error {
  constructor(message, { code = "failed", status = "failed", exitCode = null, signal = null } = {}) {
    super(String(message || "Host consent hook failed"));
    this.name = "HostConsentHookError";
    this.code = String(code || "failed");
    this.status = status;
    this.exitCode = exitCode;
    this.signal = signal;
  }
}

const isPlainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

const isPathInside = (candidate, root) => {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
};

const buildMinimalHostConsentEnv = ({ rootDir = kRootDir, openclawDir = OPENCLAW_DIR } = {}) => ({
  PATH: kHostConsentHookSafePath,
  HOME: rootDir,
  OPENCLAW_STATE_DIR: openclawDir,
  OPENCLAW_CONFIG_PATH: resolveOpenclawChildConfigPath(openclawDir),
  ALPHACLAW_ROOT_DIR: rootDir,
});

const buildHostConsentEnvelope = ({ phase, accountId = "default", groupId, people = [] }) => {
  const isGrant = phase === "grant";
  const normalizedPeople = isGrant
    ? [...new Set(people.map((entry) => String(typeof entry === "object" && entry !== null ? entry.id : entry).trim()))]
        .filter((id) => kUserIdPattern.test(id))
        .sort((a, b) => a.localeCompare(b))
        .map((id) => ({ id }))
    : [];
  return {
    version: kConsentEnvelopeVersion,
    kind: kConsentEnvelopeKind,
    phase: isGrant ? "grant" : "revoke",
    actor: { type: "human" },
    accountId: String(accountId || "default"),
    groupId: String(groupId || ""),
    scope: kConsentScopeChatOnly,
    people: normalizedPeople,
    grants: {
      chat: isGrant,
      tools: false,
      privateData: false,
      directMessages: false,
      inherited: false,
    },
  };
};

const assertValidConsentEnvelope = (envelope) => {
  const refuse = (reason) =>
    new HostConsentHookError("Invalid host consent envelope: " + reason, {
      code: "invalid_envelope",
      status: "refused",
    });
  if (!isPlainObject(envelope)) throw refuse("envelope must be an object");
  if (envelope.version !== kConsentEnvelopeVersion) throw refuse("unsupported version");
  if (envelope.kind !== kConsentEnvelopeKind) throw refuse("unknown kind");
  if (envelope.actor?.type !== "human") throw refuse("actor must be human");
  if (envelope.phase !== "grant" && envelope.phase !== "revoke") throw refuse("invalid phase");
  if (envelope.scope !== kConsentScopeChatOnly) throw refuse("scope must be chat-only");
  if (typeof envelope.accountId !== "string" || !envelope.accountId.trim()) throw refuse("missing accountId");
  if (typeof envelope.groupId !== "string" || !kGroupIdPattern.test(envelope.groupId)) throw refuse("invalid groupId");
  if (!Array.isArray(envelope.people)) throw refuse("people must be an array");
  for (const person of envelope.people) {
    if (!isPlainObject(person) || typeof person.id !== "string" || !kUserIdPattern.test(person.id)) {
      throw refuse("invalid person entry");
    }
  }
  const grants = envelope.grants;
  if (!isPlainObject(grants)) throw refuse("missing grants");
  const expectedChat = envelope.phase === "grant";
  if (
    grants.chat !== expectedChat ||
    grants.tools !== false ||
    grants.privateData !== false ||
    grants.directMessages !== false ||
    grants.inherited !== false
  ) {
    throw refuse("grants must remain strictly chat-only");
  }
};

const buildGrantedDownstream = (peopleIds = []) => ({
  state: "granted",
  authorized: true,
  scope: kConsentScopeChatOnly,
  people: [...new Set(peopleIds.map((id) => String(id).trim()))]
    .filter((id) => kUserIdPattern.test(id))
    .sort((a, b) => a.localeCompare(b)),
});

const buildNotConnectedDownstream = (humanStep = kNoHostHookHumanStep) => ({
  state: "not_connected",
  authorized: false,
  humanStep: String(humanStep || kNoHostHookHumanStep),
});

const hostConsentHookExecPath = ({ fd, realPath, platform, pid }) =>
  platform === "linux" ? `/proc/${pid}/fd/${fd}` : realPath;

const validateAndOpenHostConsentHook = ({
  hookPath,
  rootDir = kRootDir,
  openclawDir = OPENCLAW_DIR,
  realpathSync = fs.realpathSync,
  lstatSync = fs.lstatSync,
  openSync = fs.openSync,
  fstatSync = fs.fstatSync,
  statSync = fs.statSync,
  closeSync = fs.closeSync,
  platform = process.platform,
  pid = process.pid,
}) => {
  const configured = typeof hookPath === "string" ? hookPath.trim() : "";
  const refuse = (message, code) =>
    new HostConsentHookError(message, { code, status: "refused" });

  if (!configured) {
    throw refuse("Host consent hook path is empty", "not_configured");
  }
  if (/[\0\r\n]/.test(configured)) {
    throw refuse("Host consent hook path contains invalid control characters", "invalid_path");
  }
  if (!path.isAbsolute(configured)) {
    throw refuse("Host consent hook path must be absolute", "not_absolute");
  }

  let linkStat;
  try {
    linkStat = lstatSync(configured);
  } catch (error) {
    throw refuse(`Host consent hook not found (${error.code || "ENOENT"})`, "not_found");
  }
  if (typeof linkStat?.isSymbolicLink === "function" && linkStat.isSymbolicLink()) {
    throw refuse("Host consent hook must not be a symlink", "symlink");
  }

  let realPath;
  try {
    realPath = realpathSync(configured);
  } catch (error) {
    throw refuse(`Host consent hook not found (${error.code || "ENOENT"})`, "not_found");
  }

  const canonicalDir = (dir) => {
    try {
      return realpathSync(dir);
    } catch {
      return dir;
    }
  };
  for (const [label, dir] of [
    ["the AlphaClaw root", rootDir],
    ["the OpenClaw state dir", openclawDir],
  ]) {
    if (isPathInside(realPath, dir) || isPathInside(realPath, canonicalDir(dir))) {
      throw refuse(`Host consent hook must live outside ${label}`, "in_tree");
    }
  }
  if (realPath !== configured) {
    throw refuse("Host consent hook path must be canonical (no symlinked path components)", "symlink");
  }

  let fd;
  try {
    fd = openSync(realPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (error) {
    throw refuse(
      error.code === "ELOOP"
        ? "Host consent hook must not be a symlink"
        : `Host consent hook could not be opened (${error.code || "open_failed"})`,
      error.code === "ELOOP" ? "symlink" : "open_failed",
    );
  }

  try {
    let stat;
    try {
      stat = fstatSync(fd);
    } catch (error) {
      throw refuse(`Host consent hook could not be inspected (${error.code || "check_failed"})`, "check_failed");
    }
    if (!stat.isFile()) {
      throw refuse("Host consent hook must be an executable regular file", "not_regular_file");
    }
    if (stat.uid !== 0) {
      throw refuse(`Host consent hook must be owned by root (uid 0), found uid ${stat.uid}`, "not_root_owned");
    }
    if ((stat.mode & 0o111) === 0) {
      throw refuse("Host consent hook must be executable", "not_executable");
    }
    if ((stat.mode & 0o022) !== 0) {
      throw refuse(
        `Host consent hook must not be group- or world-writable (mode ${(stat.mode & 0o777).toString(8)})`,
        "writable_by_others",
      );
    }
    if (platform !== "linux") {
      let pathStat;
      try {
        pathStat = statSync(realPath);
      } catch (error) {
        throw refuse(`Host consent hook vanished before exec (${error.code || "ENOENT"})`, "changed_during_check");
      }
      if (pathStat.ino !== stat.ino || pathStat.dev !== stat.dev) {
        throw refuse("Host consent hook changed between inspection and exec", "changed_during_check");
      }
    }
    return {
      fd,
      realPath,
      execPath: hostConsentHookExecPath({ fd, realPath, platform, pid }),
    };
  } catch (error) {
    try {
      closeSync(fd);
    } catch {}
    throw error;
  }
};

const runTelegramHostConsentHook = async ({
  hookPath,
  envelope,
  rootDir = kRootDir,
  openclawDir = OPENCLAW_DIR,
  realpathSync = fs.realpathSync,
  lstatSync = fs.lstatSync,
  openSync = fs.openSync,
  fstatSync = fs.fstatSync,
  statSync = fs.statSync,
  closeSync = fs.closeSync,
  execFileImpl = execFile,
  platform = process.platform,
  pid = process.pid,
  env = null,
  timeoutMs = kDefaultHostConsentTimeoutMs,
  graceMs = kDefaultHostConsentGraceMs,
  maxBuffer = kHostConsentMaxBuffer,
  killProcess = process.kill.bind(process),
  log = (line) => console.log(line),
} = {}) => {
  assertValidConsentEnvelope(envelope);

  let opened;
  try {
    opened = validateAndOpenHostConsentHook({
      hookPath,
      rootDir,
      openclawDir,
      realpathSync,
      lstatSync,
      openSync,
      fstatSync,
      statSync,
      closeSync,
      platform,
      pid,
    });
  } catch (error) {
    log(
      `[alphaclaw] telegram host consent hook (${kTelegramHostConsentHookEnvKey}) refused phase=${envelope.phase} group=${envelope.groupId} code=${error?.code || "refused"}`,
    );
    throw error;
  }

  const hookEnv = env || buildMinimalHostConsentEnv({ rootDir, openclawDir });
  const stdinPayload = JSON.stringify(envelope) + "\n";

  try {
    const result = await new Promise((resolve) => {
      let settled = false;
      let hardTimer = null;
      let child = null;

      const settle = (value) => {
        if (settled) return;
        settled = true;
        if (hardTimer) clearTimeout(hardTimer);
        resolve(value);
      };

      try {
        child = execFileImpl(
          opened.execPath,
          [],
          {
            env: hookEnv,
            timeout: timeoutMs,
            killSignal: "SIGKILL",
            encoding: "utf8",
            maxBuffer,
            windowsHide: true,
          },
          (error, stdout, stderr) => {
            settle({ error, stdout: String(stdout || ""), stderr: String(stderr || "") });
          },
        );
      } catch (error) {
        settle({ error, stdout: "", stderr: "" });
        return;
      }

      if (child?.stdin && typeof child.stdin.end === "function") {
        child.stdin.on?.("error", () => {});
        try {
          child.stdin.end(stdinPayload);
        } catch {}
      }

      hardTimer = setTimeout(() => {
        if (child?.pid) {
          try {
            killProcess(child.pid, "SIGKILL");
          } catch {}
        }
        try { child?.stdin?.destroy?.(); } catch {}
        try { child?.stdout?.destroy?.(); } catch {}
        try { child?.stderr?.destroy?.(); } catch {}
        settle({
          error: Object.assign(
            new Error(`Host consent hook timed out after ${Math.round(timeoutMs / 1000)}s`),
            { killed: true, signal: "SIGKILL", timedOut: true },
          ),
          stdout: "",
          stderr: "",
        });
      }, Math.max(1, Number(timeoutMs) || kDefaultHostConsentTimeoutMs) + Math.max(0, Number(graceMs) || 0));
      hardTimer.unref?.();
    });

    if (result.error) {
      const err = result.error;
      const isMaxBuffer = err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
      const isTimeout = !isMaxBuffer && Boolean(err.timedOut || (err.killed && err.signal === "SIGKILL"));
      const exitCode = typeof err.code === "number" ? err.code : null;
      const signal = err.signal || null;
      const code = isMaxBuffer
        ? "max_buffer"
        : isTimeout
          ? "timeout"
          : exitCode !== null || signal !== null
            ? "nonzero_exit"
            : "spawn_failed";
      log(
        `[alphaclaw] telegram host consent hook (${kTelegramHostConsentHookEnvKey}) failed phase=${envelope.phase} group=${envelope.groupId} code=${code}`,
      );
      const summary = isTimeout
        ? `Host consent hook timed out after ${Math.round(timeoutMs / 1000)}s`
        : exitCode !== null
          ? `Host consent hook exited with code ${exitCode}`
          : signal
            ? `Host consent hook terminated by signal ${signal}`
            : `Host consent hook failed (${code})`;
      throw new HostConsentHookError(summary, { code, status: "failed", exitCode, signal });
    }

    const trimmedStdout = result.stdout.trim();
    if (trimmedStdout.startsWith("{")) {
      let parsed = null;
      try {
        parsed = JSON.parse(trimmedStdout);
      } catch {}
      if (isPlainObject(parsed) && parsed.ok === false) {
        const rawReason = typeof parsed.error === "string" ? parsed.error : typeof parsed.reason === "string" ? parsed.reason : "";
        const safeReason = redactSecretText(rawReason).replace(/[\r\n]+/g, " ").trim().slice(0, 160);
        log(
          `[alphaclaw] telegram host consent hook (${kTelegramHostConsentHookEnvKey}) rejected phase=${envelope.phase} group=${envelope.groupId}`,
        );
        throw new HostConsentHookError(
          safeReason ? `Host consent hook refused: ${safeReason}` : "Host consent hook refused the consent",
          { code: "refused_by_hook", status: "failed", exitCode: 0 },
        );
      }
    }

    log(
      `[alphaclaw] telegram host consent hook (${kTelegramHostConsentHookEnvKey}) succeeded phase=${envelope.phase} group=${envelope.groupId}`,
    );
    return { ok: true };
  } finally {
    try {
      closeSync(opened.fd);
    } catch {}
  }
};

// Returns null when ALPHACLAW_TELEGRAM_HOST_CONSENT_HOOK is unset so callers
// report downstream.state === "not_connected". When set, returns an async hook
// function that validates and executes the configured executable on each call.
const createEnvHostConsentHook = ({
  env = process.env,
  rootDir = kRootDir,
  openclawDir = OPENCLAW_DIR,
  log = (line) => console.log(line),
  ...deps
} = {}) => {
  const configured = typeof env?.[kTelegramHostConsentHookEnvKey] === "string"
    ? env[kTelegramHostConsentHookEnvKey].trim()
    : "";
  if (!configured) return null;
  return async (envelope) =>
    runTelegramHostConsentHook({
      hookPath: configured,
      envelope,
      rootDir,
      openclawDir,
      log,
      ...deps,
    });
};

module.exports = {
  kTelegramHostConsentHookEnvKey,
  kHostConsentHookSafePath,
  kDefaultHostConsentTimeoutMs,
  kDefaultHostConsentGraceMs,
  kConsentEnvelopeVersion,
  kConsentEnvelopeKind,
  kConsentScopeChatOnly,
  kNoHostHookHumanStep,
  kHostConsentPendingHumanStep,
  kHostApprovedNotToldHumanStep,
  kHostRevokePendingHumanStep,
  HostConsentHookError,
  buildMinimalHostConsentEnv,
  buildHostConsentEnvelope,
  assertValidConsentEnvelope,
  buildGrantedDownstream,
  buildNotConnectedDownstream,
  validateAndOpenHostConsentHook,
  runTelegramHostConsentHook,
  createEnvHostConsentHook,
};
