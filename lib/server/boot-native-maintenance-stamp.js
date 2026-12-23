// The boot's native maintenance (Codex migration, then Codex plugin
// reconciliation) runs when something it reads changed, not on every boot
// (ALPH-44). The gateway is down while it runs.
//
// The stamp (<managedDir>/codex-maintenance.json) records what the last
// successful run saw. The next boot skips only when every input still
// matches; anything it cannot read counts as changed, so a doubt runs the
// migration. The inputs:
//   - the executing OpenClaw build (dist/build-info.json buildId, else the
//     package version): a pin change runs it;
//   - the maintenance revision (kMaintenanceRevision): a new migration runs it;
//   - a hash of what the helpers read in openclaw.json, as the run left it:
//     the agents, models, auth, plugins and session (where the session stores
//     are) sections, and every model setting outside them (hooks, channels,
//     speech). A write to one of those (Connect Codex, a restore, a hand edit)
//     runs it; any other setting does not;
//   - the auth profile ids, providers and types of every agent store, never
//     their credentials: a new or renamed profile runs it;
//   - any legacy JSON auth store (auth-profiles.json, auth.json) under an
//     agent, by name, size and mtime: one that appears or changes runs it;
//   - the installed Codex plugin packages (name and version): a plugin
//     installed or replaced since runs the reconciliation.
// The config hash is taken right after the helpers, so the boot steps that
// follow (exec defaults, Control UI proxy, hooks) can change it once on a
// fresh install; that boot's next restart runs the helpers one more time and
// records the converged file.
//
// A run never deletes the stamp first: one that is cut short leaves the last
// one, or the one it wrote once the config and sign-ins were done, so v0.10.431
// still starts at once after a rollback. A second file,
// codex-maintenance-run.json { startedAt, sessionsDone }, exists from the start
// of a run until all of it is done, and makes the next boot run again.
//
// Reading every saved session is the slow part, so a run leaves it out when an
// earlier one covers it (areCodexSessionsConverted).
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { writeFileAtomic } = require("./utils/safe-file");
const { readOpenclawConfig } = require("./openclaw-config");
const { isNonArrayObject } = require("./utils/object");
const { isValidAgentId } = require("./agents/shared");

const kCodexMaintenanceStampFileName = "codex-maintenance.json";
const kCodexMaintenanceStampSchema = "alphaclaw.codex-maintenance.v1";
const kCodexMaintenanceRunFileName = "codex-maintenance-run.json";
const kLegacyAuthFileNames = ["auth-profiles.json", "auth.json"];
// Change it only when boxes that already ran the helpers must run them again:
// a new migration, never a refactor or a comment. The guard in
// tests/server/boot-native-maintenance.test.js fails when a helper's source
// changes, and asks for that decision. This first value is what v0.10.431,
// which hashed its own source files, records and expects, so a box moving to
// or back from it does not run them again.
const kMaintenanceRevision = "00d98c21698eddd85f1aa03a7feefc2d03f8c7dee3ddaa5eb6e7f2fc130dcd87";
// The contract with scripts/migrate-openclaw-codex.js: its stdout line once
// the config and sign-ins are done, and the flag that leaves the saved
// sessions out unless that part converted something.
const kCodexMigrationConfigDoneLine = "[alphaclaw] Codex config and sign-ins are migrated";
const kCodexMigrationSessionsIfRepairedFlag = "--sessions-if-repaired";

const sha256 = (value) => crypto.createHash("sha256").update(value).digest("hex");

const kMaintenanceConfigSections = ["agents", "auth", "models", "plugins", "session"];

const collectModelSettings = (value, keyPath = []) => {
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, child]) => {
    const childPath = [...keyPath, key];
    return /model/i.test(key) ? [[childPath, child]] : collectModelSettings(child, childPath);
  });
};

const describeMaintenanceConfig = (config) => {
  if (!isNonArrayObject(config)) throw new Error("config root is not an object");
  const rest = Object.fromEntries(Object.entries(config).filter(([key]) => !kMaintenanceConfigSections.includes(key)));
  return JSON.stringify([kMaintenanceConfigSections.map((key) => config[key] ?? null), collectModelSettings(rest)]);
};

const readDirNames = (dir, fsModule) => {
  try {
    return fsModule.readdirSync(dir).sort();
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
};

const readOpenclawBuildId = ({ packageDir, fsModule = fs }) => {
  if (!packageDir) return null;
  for (const [file, key] of [[path.join(packageDir, "dist", "build-info.json"), "buildId"], [path.join(packageDir, "package.json"), "version"]]) {
    try {
      const value = JSON.parse(fsModule.readFileSync(file, "utf8"))?.[key];
      if (typeof value === "string" && value.trim()) return value.trim();
    } catch {}
  }
  return null;
};

const readOpenclawPackageVersion = ({ packageDir, fsModule = fs }) => {
  const version = packageDir ? readPackageVersion(packageDir, fsModule) : null;
  return ["missing", "unknown"].includes(version) ? null : version;
};

// Profile ids, providers and types only: the fingerprint must change when a
// profile is added or renamed, and must not change when a token refreshes.
const describeAuthProfiles = (store) =>
  Object.entries(isNonArrayObject(store?.profiles) ? store.profiles : {})
    .map(([id, profile]) => `${id}|${profile?.provider || ""}|${profile?.type || profile?.mode || ""}`)
    .sort();

const readAgentIds = ({ stateDir, fsModule }) =>
  readDirNames(path.join(stateDir, "agents"), fsModule).filter(isValidAgentId);

const describeLegacyAuthFiles = ({ stateDir, agentIds, fsModule }) =>
  agentIds.flatMap((agentId) => kLegacyAuthFileNames.flatMap((name) => {
    try {
      const stat = fsModule.statSync(path.join(stateDir, "agents", agentId, "agent", name));
      return [`${agentId}/${name}|${stat.size}|${Math.round(stat.mtimeMs)}`];
    } catch (error) {
      if (error?.code === "ENOENT") return [];
      throw error;
    }
  }));

// OpenClaw installs a global plugin as an npm project under the state dir
// (2026.10: npm/projects/openclaw-codex-<hash>); older builds used
// extensions/<id>. Either layout, a Codex package's version is the input.
const describeCodexPluginInstalls = ({ stateDir, fsModule }) => {
  const installs = [];
  const npmProjects = path.join(stateDir, "npm", "projects");
  for (const name of readDirNames(npmProjects, fsModule).filter((entry) => entry.includes("codex"))) {
    installs.push(`npm/${name}@${readPackageVersion(path.join(npmProjects, name, "node_modules", "@openclaw", "codex"), fsModule)}`);
  }
  const extensions = path.join(stateDir, "extensions");
  for (const name of readDirNames(extensions, fsModule).filter((entry) => entry.includes("codex"))) {
    installs.push(`extensions/${name}@${readPackageVersion(path.join(extensions, name), fsModule)}`);
  }
  return installs;
};

const readPackageVersion = (dir, fsModule) => {
  try {
    return String(JSON.parse(fsModule.readFileSync(path.join(dir, "package.json"), "utf8")).version || "unknown");
  } catch {
    return "missing";
  }
};

// Agents with a folder of their own → [[id, agentDir]], from either roster shape.
const listConfiguredAgentDirs = (config) => {
  const { entries, list } = config?.agents || {};
  return [...Object.entries(entries || {}), ...(Array.isArray(list) ? list.map((agent) => [agent?.id, agent]) : [])]
    .flatMap(([id, agent]) => (typeof agent?.agentDir === "string" && agent.agentDir.trim() ? [[id, agent.agentDir.trim()]] : []));
};

// AlphaClaw writes the usual folder out for every agent it adds.
const describeSessionStores = ({ config = null, stateDir = "" } = {}) => sha256(JSON.stringify([
  kMaintenanceRevision,
  config?.session?.store ?? null,
  listConfiguredAgentDirs(config).filter(([id, dir]) => path.resolve(dir) !== path.resolve(stateDir, "agents", String(id), "agent")).sort(),
]));

// → the inputs, or null when something could not be read (the caller then
// runs the maintenance).
const collectCodexMaintenanceInputs = ({
  configPath,
  stateDir,
  packageDir,
  loadAuthStore,
  fsModule = fs,
}) => {
  try {
    const buildId = readOpenclawBuildId({ packageDir, fsModule });
    if (!buildId || !loadAuthStore) return null;
    const agentIds = readAgentIds({ stateDir, fsModule });
    const authProfiles = [];
    for (const agentId of agentIds) {
      const store = loadAuthStore(agentId);
      if (store?.unavailable) return null;
      authProfiles.push(...describeAuthProfiles(store).map((entry) => `${agentId}:${entry}`));
    }
    const config = readOpenclawConfig({ fsModule, configPath, fallback: null });
    return {
      openclawBuild: buildId,
      scripts: kMaintenanceRevision,
      config: sha256(describeMaintenanceConfig(config)),
      authProfiles: sha256(authProfiles.join("\n")),
      legacyAuthFiles: sha256(describeLegacyAuthFiles({ stateDir, agentIds, fsModule }).join("\n")),
      codexPlugin: sha256(describeCodexPluginInstalls({ stateDir, fsModule }).join("\n")),
      // Says when the saved sessions need reading again: another place they
      // are kept, or a new migration. v0.10.431 neither writes nor compares it.
      sessions: describeSessionStores({ config, stateDir }),
    };
  } catch {
    return null;
  }
};

const stampPath = (managedDir) => path.join(managedDir, kCodexMaintenanceStampFileName);

const readCodexMaintenanceStamp = ({ managedDir, fsModule = fs }) => {
  try {
    const parsed = JSON.parse(fsModule.readFileSync(stampPath(managedDir), "utf8"));
    if (parsed?.schema !== kCodexMaintenanceStampSchema || !isNonArrayObject(parsed.inputs)) return null;
    return parsed;
  } catch {
    return null;
  }
};

const kInputReasons = {
  openclawBuild: "OpenClaw build changed",
  scripts: "new Codex migration",
  config: "openclaw.json changed",
  authProfiles: "auth profiles changed",
  legacyAuthFiles: "legacy auth store changed",
  codexPlugin: "Codex plugin install changed",
};

// → null when the stamp covers the current inputs, else why it must run.
const decideCodexMaintenance = ({ stamp, inputs }) => {
  if (!inputs) return "inputs unreadable";
  if (!stamp) return "no record of a completed run";
  for (const [key, reason] of Object.entries(kInputReasons)) {
    if (stamp.inputs[key] !== inputs[key]) return reason;
  }
  return null;
};

// v0.10.431 did not record where the sessions were. Its run covers the usual
// place, or any place when the config is still the one it saw.
const coversSessionStores = ({ stamp, inputs }) => {
  if (stamp.inputs.sessions) return stamp.inputs.sessions === inputs.sessions;
  return stamp.inputs.scripts === inputs.scripts &&
    (stamp.inputs.config === inputs.config || inputs.sessions === describeSessionStores());
};

// Whether the saved sessions need no reading unless the config or sign-ins
// change now. The last run covers them on its own build, revision and session
// stores. On a new build, or after a run that was cut short, a successful
// `openclaw doctor --fix` on this version does: it makes the same pass. A
// database or an agent folder put in place by hand needs that Doctor too, as
// OpenClaw asks.
const areCodexSessionsConverted = ({ stamp, inputs, unfinished, doctor, openclawVersion }) => {
  if (!stamp || !inputs || !coversSessionStores({ stamp, inputs })) return false;
  const unreadSince = unfinished && !unfinished.sessionsDone ? unfinished.startedAt : null;
  if (unreadSince == null && stamp.inputs.openclawBuild === inputs.openclawBuild) return true;
  return Boolean(openclawVersion) && doctor?.openclawVersion === openclawVersion && Number(doctor.at) > (unreadSince ?? 0);
};

const runPath = (managedDir) => path.join(managedDir, kCodexMaintenanceRunFileName);

// → the run that did not finish, or null. A file that cannot be read counts as
// one no Doctor covers.
const readUnfinishedCodexRun = ({ managedDir, fsModule = fs }) => {
  try {
    const { startedAt, sessionsDone } = JSON.parse(fsModule.readFileSync(runPath(managedDir), "utf8"));
    return { startedAt: Number.isFinite(startedAt) ? startedAt : Infinity, sessionsDone: sessionsDone === true };
  } catch (error) {
    return error?.code === "ENOENT" ? null : { startedAt: Infinity, sessionsDone: false };
  }
};

const noteCodexRun = ({ managedDir, startedAt, sessionsDone = false, fsModule = fs, logger = console }) => {
  try {
    writeFileAtomic(runPath(managedDir), `${JSON.stringify({ startedAt, sessionsDone })}\n`, { fsModule });
    return true;
  } catch (error) {
    logger.warn?.(`[alphaclaw] could not note the Codex maintenance run (${error?.code || "write failed"})`);
    return false;
  }
};

// → whether there is none any more. Removing a file works on a full disk.
const dropCodexMaintenanceStamp = ({ managedDir, fsModule = fs }) => {
  try {
    fsModule.rmSync(stampPath(managedDir), { force: true });
    return true;
  } catch {
    return false;
  }
};

const clearCodexRun = ({ managedDir, fsModule = fs }) => {
  try {
    fsModule.rmSync(runPath(managedDir), { force: true });
  } catch {}
};

const writeCodexMaintenanceStamp = ({ managedDir, inputs, completedAt = Date.now(), fsModule = fs, logger = console }) => {
  try {
    writeFileAtomic(
      stampPath(managedDir),
      `${JSON.stringify({ schema: kCodexMaintenanceStampSchema, completedAt: new Date(completedAt).toISOString(), inputs }, null, 2)}\n`,
      { fsModule },
    );
    return true;
  } catch (error) {
    logger.warn?.(`[alphaclaw] could not record the Codex maintenance run (${error?.code || "write failed"})`);
    return false;
  }
};

module.exports = {
  kCodexMaintenanceStampFileName,
  kCodexMaintenanceStampSchema,
  kMaintenanceRevision,
  kCodexMigrationConfigDoneLine,
  kCodexMigrationSessionsIfRepairedFlag,
  collectCodexMaintenanceInputs,
  readCodexMaintenanceStamp,
  decideCodexMaintenance,
  areCodexSessionsConverted,
  listConfiguredAgentDirs,
  readUnfinishedCodexRun,
  noteCodexRun,
  dropCodexMaintenanceStamp,
  clearCodexRun,
  readOpenclawPackageVersion,
  writeCodexMaintenanceStamp,
};
