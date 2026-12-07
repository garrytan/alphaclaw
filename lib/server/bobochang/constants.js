const path = require("path");

const kBobochangKidAgentId = "bobochang-kid";
const kBobochangKidDisplayName = "Bobochang Kid";
const kBobochangKidWorkspaceFolder = "workspace-bobochang-kid";
const kGbrainContextDisabledSentinel = ".gbrain-context-disabled";
const kGbrainContextDisabledContent =
  "gbrain-context-disabled: non-owner bobochang-kid isolation profile\n";
const kGbrainContextEnginePluginId = "gbrain-context-engine";

const kBobochangQueuePrefix = "bobochang:";
const kBobochangAskDadNoteIntent = "bobochang.ask_dad.note.v1";
const kBobochangMaxPayloadBytes = 32768;
const kBobochangNoteMinChars = 1;
const kBobochangNoteMaxChars = 280;
const kBobochangNoteIdPattern = /^[A-Za-z0-9_-]{8,128}$/;
const kBobochangChildIdPattern = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

const kBobochangKidRunPrefix = "bobochang-kid-";
const kBobochangKidSessionKeyPattern =
  /^agent:bobochang-kid:kid-[a-f0-9]{32}(?::t-[a-f0-9]{16})?$/;

const kBobochangKidAllowedTools = Object.freeze([]);
const kBobochangForbiddenWorkspaceFiles = Object.freeze([
  "USER.md",
  "MEMORY.md",
  "AGENTS.md",
  "SOUL.md",
  "IDENTITY.md",
  "DREAMS.md",
  "BOOTSTRAP.md",
]);

const resolveBobochangKidPaths = ({ openclawDir }) => {
  const baseDir = path.resolve(String(openclawDir || ""));
  const workspacePath = path.join(baseDir, kBobochangKidWorkspaceFolder);
  const agentDirPath = path.join(baseDir, "agents", kBobochangKidAgentId, "agent");
  const sentinelPath = path.join(workspacePath, kGbrainContextDisabledSentinel);
  return {
    openclawDir: baseDir,
    workspacePath,
    agentDirPath,
    sentinelPath,
  };
};

module.exports = {
  kBobochangKidAgentId,
  kBobochangKidDisplayName,
  kBobochangKidWorkspaceFolder,
  kGbrainContextDisabledSentinel,
  kGbrainContextDisabledContent,
  kGbrainContextEnginePluginId,
  kBobochangQueuePrefix,
  kBobochangAskDadNoteIntent,
  kBobochangMaxPayloadBytes,
  kBobochangNoteMinChars,
  kBobochangNoteMaxChars,
  kBobochangNoteIdPattern,
  kBobochangChildIdPattern,
  kBobochangKidRunPrefix,
  kBobochangKidSessionKeyPattern,
  kBobochangKidAllowedTools,
  kBobochangForbiddenWorkspaceFiles,
  resolveBobochangKidPaths,
};
