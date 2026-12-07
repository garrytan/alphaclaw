const crypto = require("crypto");

// AlphaClaw's subagent-spawn acknowledgment hook (GST-5668): observes
// OpenClaw's subagent_spawned and subagent_progress ("started") lifecycle
// hooks and logs one redacted marker line per top-level Telegram child run.
// AlphaClaw's server reads the marker from gateway output, coalesces parallel
// spawns in the same chat or forum topic, resolves the target via
// sessions.list, and posts one fixed human acknowledgment through the Telegram
// Bot API. Never touches the network or filesystem, never throws into
// OpenClaw, and never logs prompt text, task labels, user ids, or chat/topic
// ids (only 16-hex sha256 hashes of the lowercased requester session key and
// child run id).
const kPluginId = "subagent-ack";
const kMarker = "[subagent-ack]";
const kSpawnedLine = "spawned ";
const kMaxSeenRuns = 500;
const kBackgroundSessionPattern = /:(?:subagent|cron|hook|doctor|slash)(?::|$)|:lane-[^:]+(?::|$)/i;
const kTelegramSessionPattern = /:telegram:(?:(?:[^:]+:)?direct|group):/i;

const sessionKeyHash = (sessionKey) =>
  crypto.createHash("sha256").update(String(sessionKey ?? "").trim().toLowerCase()).digest("hex").slice(0, 16);

const runKeyHash = (runKey) =>
  crypto.createHash("sha256").update(String(runKey ?? "").trim()).digest("hex").slice(0, 16);

const isBackgroundRequesterSession = (sessionKey) => kBackgroundSessionPattern.test(String(sessionKey ?? "").trim());

const isTelegramRequester = (event, requesterSessionKey) => {
  const channel = String(event?.requester?.channel || "").trim().toLowerCase();
  if (channel && channel !== "telegram") return false;
  return channel === "telegram" || kTelegramSessionPattern.test(requesterSessionKey);
};

const createSubagentAckPlugin = () => ({
  id: kPluginId,
  name: "AlphaClaw Subagent Spawn Ack",
  description: "Emits redacted spawn markers for top-level Telegram subagent launches so AlphaClaw can acknowledge background work",
  register: (api) => {
    const logger = api?.logger;
    const seenRuns = new Set();

    const recordRun = (runKey) => {
      if (seenRuns.has(runKey)) return false;
      seenRuns.add(runKey);
      if (seenRuns.size > kMaxSeenRuns) {
        const oldest = seenRuns.values().next().value;
        if (oldest !== undefined) seenRuns.delete(oldest);
      }
      return true;
    };

    const handleSpawn = (event, ctx) => {
      try {
        const requesterSessionKey = String(ctx?.requesterSessionKey || "").trim();
        if (!requesterSessionKey || isBackgroundRequesterSession(requesterSessionKey)) return undefined;
        if (!isTelegramRequester(event, requesterSessionKey)) return undefined;
        const runKey = String(event?.runId || ctx?.runId || event?.childSessionKey || ctx?.childSessionKey || "").trim();
        if (!runKey) return undefined;
        if (!recordRun(runKey)) return undefined;
        logger?.info?.(kMarker + " " + kSpawnedLine + "chat=" + sessionKeyHash(requesterSessionKey) + " run=" + runKeyHash(runKey));
      } catch {}
      return undefined;
    };

    api.on("subagent_spawned", (event, ctx) => handleSpawn(event, ctx));
    api.on("subagent_progress", (event, ctx) => {
      if (event?.phase !== "started") return undefined;
      return handleSpawn(event, ctx);
    });
    logger?.info?.(kMarker + " active: marks top-level Telegram subagent launches");
  },
});

const plugin = createSubagentAckPlugin();
module.exports = plugin;
module.exports.default = plugin;
module.exports.createSubagentAckPlugin = createSubagentAckPlugin;
module.exports.kSubagentAckPluginId = kPluginId;
module.exports.kSubagentAckMarker = kMarker;
module.exports.kSubagentSpawnedLine = kSpawnedLine;
module.exports.sessionKeyHash = sessionKeyHash;
module.exports.runKeyHash = runKeyHash;
module.exports.isBackgroundRequesterSession = isBackgroundRequesterSession;
