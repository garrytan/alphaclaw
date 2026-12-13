const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { kEpisodeIdPattern } = require("../gateway-memory-monitor");
const { describeMemoryEvidence, describeMemoryBudget, describeMemorySplit } = require("../gateway-memory/evidence");
const { buildContainerMemoryCard } = require("./container-memory-card");
const { buildDiskSpaceCards } = require("./disk-space-card");
const { buildRelayCards } = require("../relay/doctor-card");
const { buildRequiredPluginsCards } = require("../required-plugins-guard");
const { buildToolsMissingCard } = require("./tools-missing-card");
const { buildNodeOptionsSignalCard } = require("./node-options-signal-card");
const { buildGatewayBindCard } = require("./gateway-bind-card");
const { buildPromptFilesCards } = require("./prompt-files-cards");
const { describeHoldRejection } = require("../openclaw-pin-state");
const { getGitSyncCode, isGitSyncSuccess, describeGitSyncFailure } = require("../../cli/git-sync-codes");
const { isGitSyncOff } = require("../../cli/git-sync");
const {
  isGitSyncFailureAlertable,
  readGitSyncStatus,
  resolveGitSyncStatusPath,
} = require("../../cli/git-sync-status");

// Post-restart evidence card window: how long a finished leak episode stays
// surfaced after the process that leaked was replaced.
const kRecentLeakEpisodeWindowMs = 24 * 60 * 60 * 1000;
const { kAlphaclawHardeningPrefix, kDoctorCardSource } = require("./constants");
const {
  findTruncatedSections,
  kDoctorSkillPromptOverheadChars,
  kDoctorSkillsMaxInPrompt,
  kDoctorSkillsMaxPromptChars,
} = require("./context-profiles");
const { formatChars } = require("./bootstrap-context");

// Deterministic workspace-health checks: no LLM, no gateway — pure local
// reads, recomputed on EVERY run (including fingerprint-reuse runs) because
// their inputs live outside the fingerprinted workspace tree. Card safety
// rules: fixPrompts are template-built from path names and our own copy only;
// workspace-derived text goes through the injected sanitizer and appears in
// display-only fields. Each check emits at most one card per stable
// sourceKey so dismissals suppress it across runs.

// Skills scan bounds mirror upstream's own discovery caps so a pathological
// skills/ tree cannot stall a run (grouped layouts scan up to 6 levels deep,
// ~300 candidates, 256KB per SKILL.md — docs/tools/skills.md).
const kSkillsScanMaxDepth = 6;
const kSkillsScanMaxCandidates = 300;
// Depth and candidate caps alone leave a hole: a WIDE tree of millions of
// non-SKILL dirents is still walked synchronously. Every visited dirent
// counts against this budget; hitting it marks the scan truncated (the same
// "estimate only" honesty the candidate cap uses).
const kSkillsScanMaxVisitedDirents = 10000;
const kSkillsNearLimitRatio = 0.85;
const kDisplayTextMaxChars = 300;
// Path-ish values lifted verbatim from openclaw.json render in card display
// fields: bounded so a pathological config value cannot flood the DB/UI.
const kDisplayPathMaxChars = 200;
// sourceKeys must stay bounded and stable: a well-formed path is its own
// suffix (unchanged from day one); anything longer than this — or failing
// the path pattern — keys on a short content hash instead (mirrors the
// content-hash sourceKey pattern in openclaw-doctor.js).
const kSourceKeyPathMaxChars = 120;
// fixPrompts are agent-dispatched: only path-shaped identifiers (no
// whitespace/control chars, bounded length) may be interpolated into them;
// anything else falls back to a generic template and stays display-only.
const kFixPromptPathPattern = /^[^\s\x00-\x1f\x7f]{1,200}$/;

// det:plugin-api-mismatch (issue #76 A4 doctor evidence): the plugin loader's
// refusal wording, verified against OpenClaw 2026.9.2 / 2026.7.1-2
// (gateway-crash-cause.js carries the same table). Matched over the latest
// PERSISTED doctor run (raw payload + error text) — never over live stderr,
// which the crash classifier owns. Version tokens are interpolated into the
// card only when they look like versions/ranges (the text is CLI-echoed and
// untrusted); anything else renders as "unknown".
const kPluginApiMismatchPattern =
  /plugin requires plugin API\s*>=\s*(\S+), but this host is (\S+)/i;
const kVersionTokenPattern = /^[A-Za-z0-9._+-]{1,40}$/;
const kPluginApiScanMaxChars = 256 * 1024;
// Default reader: the doctor db singleton (the accessor the doctor service
// itself uses). Lazy so this pure module never opens the db at load, and
// fail-open — an uninitialized db (tests, CLI) means "no evidence".
const defaultReadLatestDoctorRun = () => {
  try {
    return require("../db/doctor").getLatestDoctorRun();
  } catch {
    return null;
  }
};
const detectPluginApiMismatch = (readLatestDoctorRun) => {
  let run = null;
  try {
    run = typeof readLatestDoctorRun === "function" ? readLatestDoctorRun() : null;
  } catch {
    return null;
  }
  if (!run || typeof run !== "object") return null;
  const rawText =
    typeof run.rawResult === "string"
      ? run.rawResult
      : run.rawResult && typeof run.rawResult === "object"
        ? (() => {
            try {
              return JSON.stringify(run.rawResult);
            } catch {
              return "";
            }
          })()
        : "";
  const haystack = [rawText, typeof run.error === "string" ? run.error : ""]
    .join("\n")
    .slice(0, kPluginApiScanMaxChars);
  const match = kPluginApiMismatchPattern.exec(haystack);
  if (!match) return null;
  const clean = (token) => String(token).replace(/[;,.)"'`]+$/, "");
  const requires = clean(match[1]);
  const host = clean(match[2]);
  return {
    requires: kVersionTokenPattern.test(requires) ? requires : null,
    host: kVersionTokenPattern.test(host) ? host : null,
    matchedLine: match[0],
    runId: Number.isInteger(run.id) ? run.id : null,
  };
};

const fileExists = (rootDir, relativePath) => {
  try {
    return fs.existsSync(path.join(rootDir, relativePath));
  } catch {
    return false;
  }
};

// Exact-name directory listing: immune to case-insensitive filesystems lying
// about whether MEMORY.md and memory.md are distinct entries.
const rootEntryNames = (workspaceRoot) => {
  try {
    return new Set(fs.readdirSync(workspaceRoot));
  } catch {
    return new Set();
  }
};

// Minimal explicit frontmatter reader (first `---` block, name:/description:
// lines) — the repo has no server-side YAML parser and two fields do not
// justify a dependency. Frontmatter is by definition at the head of the
// file, so only the first few KB are read (256KB is upstream's whole-file
// cap, not a frontmatter bound); one reusable buffer serves the whole scan
// (reads are sequential) — no per-file zero-filled allocation.
const kSkillsFrontmatterReadBytes = 8 * 1024;
const kSkillsFrontmatterBuffer = Buffer.allocUnsafe(kSkillsFrontmatterReadBytes);

// Block-scalar markers (|, |-, |+, >, >-, >+): the value continues on the
// following more-indented lines. OpenClaw parses the FULL YAML value into
// the skills prompt, so those continuation chars must count toward the
// estimate; folded (>) is treated like literal — char count is what matters
// here, not exact folding semantics.
const kSkillsBlockScalarPattern = /^[|>][+-]?$/;

const readSkillFrontmatter = (filePath) => {
  let content = "";
  try {
    const fd = fs.openSync(filePath, "r");
    try {
      const bytesRead = fs.readSync(
        fd,
        kSkillsFrontmatterBuffer,
        0,
        kSkillsFrontmatterBuffer.length,
        0,
      );
      content = kSkillsFrontmatterBuffer.toString("utf8", 0, bytesRead);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
  const lines = content.split("\n");
  if ((lines[0] || "").trim() !== "---") return { name: "", description: "" };
  const result = { name: "", description: "" };
  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trim() === "---") break;
    const match = /^(name|description):\s*(.*)$/.exec(line);
    if (!match) continue;
    const inlineValue = match[2].trim();
    if (!kSkillsBlockScalarPattern.test(inlineValue)) {
      result[match[1]] = inlineValue;
      continue;
    }
    // Accumulate the block's continuation lines: the key sits at column 0
    // (the key regex is column-anchored), so any non-empty line back at
    // column 0 — the next key or the closing `---` — terminates the block.
    // Bounded by the 8KB read window like the rest of the parser.
    const blockLines = [];
    let scan = index + 1;
    for (; scan < lines.length; scan += 1) {
      const candidate = lines[scan];
      if (candidate.trim() === "") {
        blockLines.push("");
        continue;
      }
      if (candidate.length === candidate.trimStart().length) break;
      blockLines.push(candidate);
    }
    // Strip the common indent shared by the non-empty continuation lines.
    const indents = blockLines
      .filter((blockLine) => blockLine.trim() !== "")
      .map((blockLine) => blockLine.length - blockLine.trimStart().length);
    const commonIndent = indents.length ? Math.min(...indents) : 0;
    result[match[1]] = blockLines
      .map((blockLine) => blockLine.slice(commonIndent))
      .join("\n")
      .trim();
    index = scan - 1;
  }
  return result;
};

const scanWorkspaceSkills = (
  workspaceRoot,
  { maxVisitedDirents = kSkillsScanMaxVisitedDirents } = {},
) => {
  const skillsRoot = path.join(workspaceRoot, "skills");
  const found = [];
  let truncated = false;
  let visitedDirents = 0;
  const walk = (dir, depth) => {
    if (depth > kSkillsScanMaxDepth || found.length >= kSkillsScanMaxCandidates) {
      truncated = truncated || found.length >= kSkillsScanMaxCandidates;
      return;
    }
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (
        found.length >= kSkillsScanMaxCandidates ||
        visitedDirents >= maxVisitedDirents
      ) {
        truncated = true;
        return;
      }
      visitedDirents += 1;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath, depth + 1);
      } else if (entry.isFile() && entry.name === "SKILL.md") {
        const frontmatter = readSkillFrontmatter(fullPath);
        if (frontmatter) {
          found.push({
            // Relative to the skills root — callers compose "skills/<location>".
            location: path.relative(skillsRoot, dir).split(path.sep).join("/"),
            name: frontmatter.name || path.basename(dir),
            description: frontmatter.description || "",
          });
        }
      }
    }
  };
  walk(skillsRoot, 1);
  return { skills: found, truncated };
};

// Files the fail-closed readers guard (fix wave PR 7). `consequence` and
// `recovery` are the operator copy; the probe itself never parses beyond
// JSON.parse for the error position.
const kConfigUnreadableProbes = Object.freeze([
  {
    root: "managed",
    relativePath: ".alphaclaw/managed-update-attempt.json",
    validate: require("../managed-update-attempts").isManagedAttemptDocument,
    consequence: "Managed deployment updates and attempt resolution are refused so an uncertain deployment cannot be submitted twice.",
    recovery: "Check the deployment provider before restoring this record. Do not delete it to bypass a pending deployment.",
  },
  {
    root: "managed",
    relativePath: "alphaclaw-restart-intent.json",
    validate: require("../restart-intent-store").isRestartIntentDocument,
    schemaError: "invalid restart intent schema",
    consequence: "Deferred gateway restarts and receipt lookups fail closed so an uncertain restart intent is not overwritten or replayed twice.",
    recovery: "Inspect or repair alphaclaw-restart-intent.json (or restore from backup after verifying GET /api/box/restart), then retry.",
  },
  {
    root: "managed",
    relativePath: "openclaw.json",
    consequence: "OpenClaw itself may still start (it accepts JSON5), but channel, model, team, and webhook edits are refused.",
    recovery: "If the file is intentionally JSON5, keep it — AlphaClaw only refuses to REWRITE it; OpenClaw reads it fine.",
  },
  {
    root: "managed",
    relativePath: "gogcli/state.json",
    consequence: "Google accounts and the Gmail push token cannot be saved (they are not lost; the file is left untouched).",
    recovery: "Reconnecting an account will succeed once the file parses again.",
  },
  {
    root: "managed",
    relativePath: "gogcli/config.json",
    consequence: "Gmail account→client mappings are not updated (gog's own keys stay untouched).",
    recovery: "Delete the file only if you are sure gog has no other settings in it; it is re-seeded on the next boot.",
  },
  {
    root: "managed",
    relativePath: "exec-approvals.json",
    consequence: "Exec allowlist edits from the dashboard are refused.",
    recovery: "The gateway keeps using whatever it last loaded.",
  },
  {
    root: "managed",
    relativePath: "cron/system-sync.json",
    consequence: "The hourly git-sync schedule cannot be changed from the dashboard.",
    recovery: "The installed cron entry keeps running as-is.",
  },
  {
    root: "workspace",
    relativePath: "topic-registry.json",
    consequence: "Telegram topic pins cannot be synced into openclaw.json (a sync would otherwise wipe them).",
    recovery: "A `topic-registry.json.bak` is written before migrations; prefer it over hand edits.",
  },
]);

const probeUnreadableJsonFile = (filePath, validate = null, schemaError = "invalid managed update attempt schema") => {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return null; // missing is fine: every reader treats absence as empty state
  }
  if (!stat.isFile()) return null;
  let raw;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    return {
      sizeBytes: stat.size,
      mtimeIso: new Date(stat.mtimeMs).toISOString(),
      reason: `unreadable (${error.code || error.message})`,
    };
  }
  try {
    const parsed = JSON.parse(raw);
    if (validate && !validate(parsed)) throw new Error(schemaError);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        sizeBytes: stat.size,
        mtimeIso: new Date(stat.mtimeMs).toISOString(),
        reason: "root is not a JSON object",
      };
    }
    return null;
  } catch (error) {
    return {
      sizeBytes: stat.size,
      mtimeIso: new Date(stat.mtimeMs).toISOString(),
      reason: String(error.message || "invalid JSON").slice(0, 160),
    };
  }
};

const listBackupSiblings = (filePath) => {
  const base = path.basename(filePath);
  try {
    return fs
      .readdirSync(path.dirname(filePath))
      .filter((name) => name !== base && name.startsWith(base) && /\.bak(?:\.\d+)?$|\.bak-/.test(name))
      .sort()
      .slice(0, 5);
  } catch {
    return [];
  }
};

// gbrain's in-process skill resolver (gbrain setup openclaw --skill-loading):
// with it loaded, a skills listing switched off is intended, not a problem.
// Mirrors OpenClaw's resolvePluginActivationStateShared for an installed
// plugin: an empty allow list is no allowlist, and naming the id in allow
// selects it even with no entries row.
const kSkillResolverPluginId = "gbrain-skill-resolver";
const isSkillResolverEnabled = (config) => {
  const plugins = config?.plugins;
  if (!plugins || plugins.enabled === false) return false;
  const allow = Array.isArray(plugins.allow) ? plugins.allow : [];
  const entry = plugins.entries?.[kSkillResolverPluginId];
  if (Array.isArray(plugins.deny) && plugins.deny.includes(kSkillResolverPluginId)) return false;
  if (entry?.enabled === false) return false;
  const allowed = allow.includes(kSkillResolverPluginId);
  if (allow.length > 0 && !allowed) return false;
  return Boolean(entry) || allowed;
};

const buildDeterministicCards = ({
  workspaceRoot = "",
  managedRoot = "",
  profile,
  bootstrapContext = null,
  onboarded = true,
  skillsLimits = {},
  // gbrain-skill-resolver is enabled in openclaw.json: it suggests skills on
  // each turn, so a skills listing switched off is intended.
  skillResolverEnabled = false,
  // Gateway memory-leak trend (runtime data — the watchdog's cached snapshot;
  // recomputed fresh every run including reuse runs) + the shared heap-raise
  // advice string derived by the watchdog. Both optional.
  memoryTrend = null,
  heapAdvice = "",
  // Disk-space episodes (watchdog.getDiskSpace snapshot). Optional.
  diskSpace = null,
  // relayService.getStatus() for the det:relay-* card. Optional.
  relayStatus = null,
  // requiredPluginsGuard.getStatus() for the det:required-plugins-* card.
  requiredPluginsStatus = null,
  // toolInventory.getStatus() for the det:tools-missing card. Optional.
  toolInventory = null,
  // Test seam: production always scans with the default dirent budget.
  skillsScanMaxVisitedDirents = kSkillsScanMaxVisitedDirents,
  sanitize = (text) => String(text ?? ""),
  // Latest persisted doctor run (det:plugin-api-mismatch evidence). Defaults
  // to the doctor db accessor; tests inject a stub.
  readLatestDoctorRun = defaultReadLatestDoctorRun,
  // describeOpenclawPin(openclawRuntime.getInfo()): installed OpenClaw vs the
  // pin. null = not wired (no card).
  openclawPin = null,
  // findSignalCollisions(process.env.NODE_OPTIONS): Node diagnostic flags on
  // a signal OpenClaw uses for restarts. Empty = no card.
  nodeOptionsSignalCollisions = [],
  // openclaw.json gateway.bind. Anything but loopback (or unset) = card.
  gatewayBind = null,
  // readPromptFilesState(): the reference opt-out flag and the rules-restore
  // stamp from alphaclaw.json. null = not wired (no card).
  promptFiles = null,
  nowMs = Date.now(),
} = {}) => {
  const cards = [];
  const addCard = ({ sourceKey, ...card }) => {
    cards.push({
      ...card,
      status: "open",
      source: kDoctorCardSource.deterministic,
      sourceKey,
    });
  };

  // 1. Retired root files on the beta contract: their guidance is invisible
  //    to the agent. Migration debt (P1), not alarm-grade — presence alone
  //    doesn't prove critical guidance was lost.
  for (const retiredFile of profile?.retiredRootFiles || []) {
    if (!fileExists(workspaceRoot, retiredFile)) continue;
    addCard({
      sourceKey: `det:retired:${retiredFile}`,
      priority: "P1",
      category: "stale guidance",
      title: `${retiredFile} is retired on this OpenClaw version`,
      summary:
        `${retiredFile} exists in the workspace but this OpenClaw version never injects it — ` +
        `any guidance inside is invisible to the agent.`,
      recommendation:
        `Run \`openclaw doctor --fix\` to migrate ${retiredFile} (it archives the file and moves the ` +
        `content where this version reads it), or fold the guidance into AGENTS.md yourself.`,
      evidence: [{ type: "path", path: retiredFile }],
      targetPaths: [{ path: retiredFile }],
      fixPrompt:
        `Run \`openclaw doctor --fix\` to migrate the retired ${retiredFile}, or move its still-relevant ` +
        `guidance into AGENTS.md and archive the file. Verify the workspace still behaves as expected.`,
    });
  }

  // 2. Invalid or degraded bootstrap extras. AlphaClaw's own hardening extra
  //    (hooks/bootstrap/*) rejected/starved/truncated is alarm-grade: it is
  //    provably ours and provably broken. Other configured extras with
  //    rejected basenames are the user's — P1.
  const hardeningState = bootstrapContext?.hardening?.state || "unknown";
  if (hardeningState === "blocked" || hardeningState === "starved") {
    // "blocked" carries a top-level reason for the absent-file causes: plain
    // missing_file (config intact, file vanished — resync rewrites it), or a
    // REJECTED read (escapes_workspace symlink / file_too_large >2 MiB) where
    // "restart, the resync rewrites it" cannot be the fix. Each cause gets
    // its own copy; an unknown future reason degrades to the generic blocked
    // copy via the default branch, never undefined card text.
    const hardeningTopReason = String(
      bootstrapContext?.hardening?.reason || "",
    );
    const kAbsentFileReasons = [
      "missing_file",
      "escapes_workspace",
      "file_too_large",
    ];
    const hardeningBlockedAbsent =
      hardeningState === "blocked" &&
      kAbsentFileReasons.includes(hardeningTopReason);
    const hardeningFiles = hardeningBlockedAbsent
      ? (bootstrapContext?.hardening?.files || []).filter((file) => !file.exists)
      : (bootstrapContext?.hardening?.files || [])
          .filter((file) => file.exists && (file.reason || !file.injectable));
    // Each evidence line is phrased from the FILE's own reason; an absent
    // file with an empty per-file reason is plain-missing (rejected reads
    // carry their own reason) — mixed causes across files never get one
    // homogenized phrase, and the HEADLINE below goes generic when mixed.
    const hardeningFileReason = (file) =>
      String(file.reason || "") || (file.exists ? "" : "missing_file");
    const hardeningEvidencePhrases = {
      escapes_workspace:
        "resolves outside the workspace (an escaping symlink) — OpenClaw rejects the read",
      file_too_large:
        "exceeds OpenClaw's 2 MiB read cap — rejected outright, never truncated",
      missing_file: "configured in openclaw.json but missing from disk",
    };
    const hardeningMixedCauses =
      hardeningBlockedAbsent &&
      new Set(hardeningFiles.map(hardeningFileReason)).size > 1;
    // The single-cause copy key: only trusted when causes are NOT mixed.
    const hardeningCauseKey = hardeningMixedCauses ? "" : hardeningTopReason;
    const hardeningMissingFile =
      hardeningState === "blocked" && hardeningCauseKey === "missing_file";
    const hardeningEscapes =
      hardeningState === "blocked" && hardeningCauseKey === "escapes_workspace";
    const hardeningTooLarge =
      hardeningState === "blocked" && hardeningCauseKey === "file_too_large";
    // "Starved" covers two distinct causes needing opposite advice: the
    // hardening file itself over its per-file cap (shrink OUR merged content
    // / raise bootstrapMaxChars) vs. the total budget exhausted by earlier
    // root files (shrink THOSE / raise bootstrapTotalMaxChars).
    const perFileCapHit =
      hardeningState === "starved" &&
      hardeningFiles.some((file) =>
        ["file_limit", "file_and_total_limit"].includes(String(file.reason || "")),
      );
    // The sections OpenClaw cuts from each over-cap file, read from the file
    // on disk with OpenClaw's own head/tail split (findTruncatedSections).
    // Headings are AlphaClaw's generated copy, sanitized anyway.
    const cutSectionsByPath = new Map();
    for (const file of hardeningFiles) {
      if (!["file_limit", "file_and_total_limit"].includes(String(file.reason || ""))) continue;
      try {
        const content = fs.readFileSync(path.join(workspaceRoot, file.path), "utf8");
        const sections = findTruncatedSections(content, file.capChars, path.posix.basename(file.path))
          .map((title) => sanitize(title, { maxChars: 80, singleLine: true }));
        if (sections.length > 0) cutSectionsByPath.set(file.path, sections);
      } catch {}
    }
    const cutSections = [...new Set([...cutSectionsByPath.values()].flat())];
    addCard({
      // Distinct keys per severity variant: dismissing the milder starved
      // card must never suppress a later "blocked" (no safety rules at all).
      sourceKey: `det:hardening:${hardeningState}`,
      priority: "P0",
      category: "project context",
      title:
        hardeningState === "blocked"
          ? "AlphaClaw prompt hardening is not being injected"
          : "AlphaClaw prompt hardening is truncated or starved by the context budget",
      summary:
        hardeningState === "blocked"
          ? hardeningMissingFile
            ? "openclaw.json still configures AlphaClaw's hooks/bootstrap hardening extra, but the file itself is " +
              "missing from disk — something removed it since the boot resync last wrote it. The agent is running " +
              "WITHOUT AlphaClaw's safety rules."
            : hardeningEscapes
              ? "AlphaClaw's configured hooks/bootstrap hardening file resolves outside the workspace (an escaping " +
                "symlink), so OpenClaw refuses to read it — the agent is running WITHOUT AlphaClaw's safety rules."
              : hardeningTooLarge
                ? "AlphaClaw's hooks/bootstrap hardening file exceeds OpenClaw's 2 MiB read cap — it is rejected " +
                  "outright (never truncated), so the agent is running WITHOUT AlphaClaw's safety rules."
                : hardeningMixedCauses
                  ? "AlphaClaw's hooks/bootstrap hardening files are blocked for multiple distinct causes — see " +
                    "the per-file evidence below. The agent is running WITHOUT AlphaClaw's safety rules."
                  : "AlphaClaw's hooks/bootstrap hardening file is not being injected (missing config entry, rejected " +
                    "basename, or disabled hook) — the agent is running WITHOUT AlphaClaw's safety rules."
          : perFileCapHit
            ? cutSections.length > 0
              ? "An AlphaClaw hooks/bootstrap file exceeds OpenClaw's per-file injection cap, so OpenClaw cuts " +
                `these sections from the agent's context: ${cutSections.join(", ")}.`
              : "An AlphaClaw hooks/bootstrap file exceeds OpenClaw's per-file injection cap — part of its content " +
                "is cut from the agent's context."
            : "AlphaClaw's hooks/bootstrap hardening file is only partially injected — extras are last in the " +
              "injection order, so an oversized workspace starves them first and the agent sees incomplete safety rules.",
      recommendation:
        hardeningState === "blocked"
          ? hardeningMissingFile
            ? "Restart AlphaClaw — the boot resync rewrites the hardening file. If it goes missing again, look " +
              "for external cleanup jobs, manual deletions, or agent edits under hooks/bootstrap/."
            : hardeningEscapes
              ? "Delete the symlink under hooks/bootstrap/ and restart AlphaClaw — the boot resync writes a real " +
                "file. Check what created the symlink so it doesn't come back."
              : hardeningTooLarge
                ? "AlphaClaw's generated hardening file is normally a few KB — over 2 MiB means something else " +
                  "wrote to it. Restart AlphaClaw (the boot resync rewrites it), then investigate what bloated it; " +
                  "if it regenerates oversized, reduce what AlphaClaw merges into it (e.g. prune unused Telegram " +
                  "topics or Google accounts)."
                : hardeningMixedCauses
                  ? "Address each file's cause from the evidence below, then restart AlphaClaw — the boot resync " +
                    "rewrites what it manages. Anything still listed afterwards needs its own fix."
                  : "AlphaClaw re-syncs its hardening on every boot; if this persists after a restart, check that " +
                    "hooks.internal is enabled in openclaw.json and that no external change removed the " +
                    "bootstrap-extra-files entry."
          : perFileCapHit
            ? "Raise agents.defaults.bootstrapMaxChars in openclaw.json, or reduce what AlphaClaw merges into " +
              "the hardening file (e.g. prune unused Telegram topics or Google accounts so their sections shrink)."
            : "Reduce the size of the root context files (AGENTS.md, SOUL.md, MEMORY.md) so the full hardening " +
              "content fits inside OpenClaw's total bootstrap budget, or raise agents.defaults.bootstrapTotalMaxChars.",
      evidence: hardeningFiles.map((file) => {
        const reason = hardeningFileReason(file);
        const sections = cutSectionsByPath.get(file.path);
        return {
          type: "text",
          text: sections
            ? `${file.path}: ${formatChars(file.rawChars)} against a ${Number(file.capChars).toLocaleString()}-char cap; ` +
              `OpenClaw cuts ${sections.join(", ")}`
            : `${file.path}: ${hardeningEvidencePhrases[reason] || reason || "not injectable"}`,
        };
      }),
      targetPaths: [],
      // Advisory only: hooks/bootstrap/* is AlphaClaw-managed and locked —
      // the fix is config or the unmanaged root files, never editing ours.
      fixPrompt: hardeningMissingFile
        ? "AlphaClaw's configured hooks/bootstrap hardening file is missing from disk. Restart AlphaClaw so its " +
          "boot resync regenerates the file, then verify it exists again. Do not edit files under " +
          "hooks/bootstrap/ by hand — they are AlphaClaw-managed and regenerated."
        : hardeningEscapes
          ? "AlphaClaw's configured hooks/bootstrap hardening file is an escaping symlink OpenClaw refuses to " +
            "read. Delete the symlink and restart AlphaClaw so the boot resync writes a real file, then check " +
            "what created the symlink. Do not edit files under hooks/bootstrap/ by hand — they are " +
            "AlphaClaw-managed and regenerated."
          : hardeningTooLarge
            ? "AlphaClaw's hooks/bootstrap hardening file exceeds OpenClaw's 2 MiB read cap and is rejected " +
              "outright. Restart AlphaClaw so the boot resync rewrites it, then investigate what bloated the " +
              "file; if it regenerates oversized, reduce what AlphaClaw merges into it. Do not edit files under " +
              "hooks/bootstrap/ by hand — they are AlphaClaw-managed and regenerated."
            : hardeningState === "starved" && perFileCapHit
              ? "AlphaClaw's merged hardening file exceeds the per-file injection cap. Raise " +
                "agents.defaults.bootstrapMaxChars in openclaw.json (or reduce registered Telegram topics / Google " +
                "accounts so AlphaClaw's generated sections shrink). Do not edit files under hooks/bootstrap/ — " +
                "they are AlphaClaw-managed and regenerated."
              : "Reduce the combined size of the workspace root context files (AGENTS.md, SOUL.md, MEMORY.md) so " +
                "AlphaClaw's hooks/bootstrap hardening fits in the total bootstrap budget. Do not edit files under " +
                "hooks/bootstrap/ — they are AlphaClaw-managed and regenerated.",
    });
  }
  for (const blocked of bootstrapContext?.blockedExtraFiles || []) {
    if (blocked.path.startsWith(kAlphaclawHardeningPrefix)) continue;
    // blocked.path comes verbatim from openclaw.json — only a path-shaped
    // value may reach the agent-dispatched fixPrompt, and even display-only
    // fields must not carry control chars or unbounded length into the
    // DB/UI. sourceKeys stay byte-stable for well-formed paths; anything
    // pathological keys on a short content hash instead (bounded, and still
    // stable per raw value so dismissal suppression keeps working).
    const rawPath = String(blocked.path || "");
    const pathIsWellFormed = kFixPromptPathPattern.test(rawPath);
    const displayPath = sanitize(rawPath, {
      maxChars: kDisplayPathMaxChars,
      singleLine: true,
    });
    const sourceKeySuffix =
      pathIsWellFormed && rawPath.length <= kSourceKeyPathMaxChars
        ? rawPath
        : crypto.createHash("sha256").update(rawPath).digest("hex").slice(0, 12);
    const fixPromptSubject = pathIsWellFormed
      ? `The bootstrap extra ${rawPath}`
      : "A configured bootstrap extra";
    addCard({
      sourceKey: `det:extra-invalid:${sourceKeySuffix}`,
      priority: "P1",
      category: "project context",
      title: `Configured bootstrap extra ${displayPath} is not injectable on this version`,
      summary:
        `openclaw.json lists ${displayPath} under bootstrap-extra-files, but its basename is not in this ` +
        `OpenClaw version's allowlist — it is silently never injected.`,
      recommendation:
        `Rename the file to an allowed bootstrap basename (${(profile?.allowedExtraBasenames || []).join(", ")}) ` +
        `or fold its content into an injected file, then update the bootstrap-extra-files entry.`,
      evidence: [{ type: "path", path: displayPath }],
      targetPaths: [{ path: displayPath }],
      fixPrompt:
        `${fixPromptSubject} is configured but never injected on this OpenClaw version ` +
        `(basename not allowed). Move its content into a file OpenClaw injects, and remove the stale entry ` +
        `from hooks.internal.entries["bootstrap-extra-files"].paths in openclaw.json.`,
    });
  }

  // 3. MEMORY.md near/over its injection budget: the curated long-term file
  //    should be distilled, not truncated (docs/concepts/memory.md doctrine).
  const memoryFile = (bootstrapContext?.files || []).find(
    (file) => file.path === "MEMORY.md" && file.exists,
  );
  if (memoryFile?.truncatedByFileLimit) {
    addCard({
      // Distinct from the near-limit key: dismissing the early P2 warning
      // must not suppress the later, more severe truncation escalation.
      sourceKey: "det:memory-budget:over",
      priority: "P1",
      category: "memory hygiene",
      title: "MEMORY.md exceeds its Project Context budget",
      summary:
        `MEMORY.md is ${formatChars(memoryFile.rawChars)} against a ${formatChars(memoryFile.capChars)} ` +
        `injection cap — the agent sees a truncated copy of its long-term memory every session.`,
      recommendation:
        "Distill MEMORY.md into a shorter durable summary and move detailed history into memory/*.md daily " +
        "files (retrieved on demand via memory tools), or intentionally raise the bootstrap limits.",
      evidence: [
        { type: "path", path: "MEMORY.md" },
        {
          type: "text",
          text: `Raw ${formatChars(memoryFile.rawChars)}, cap ${formatChars(memoryFile.capChars)}.`,
        },
      ],
      targetPaths: [{ path: "MEMORY.md" }],
      fixPrompt:
        "Distill MEMORY.md: keep only curated durable facts, move detailed or dated history into memory/*.md " +
        "daily files, and keep the most important entries near the top. Do not delete information — relocate it.",
    });
  } else if (memoryFile?.nearFileLimit) {
    addCard({
      sourceKey: "det:memory-budget:near",
      priority: "P2",
      category: "memory hygiene",
      title: "MEMORY.md is approaching its Project Context budget",
      summary:
        `MEMORY.md is ${formatChars(memoryFile.rawChars)} — within 15% of its ${formatChars(memoryFile.capChars)} ` +
        `injection cap. It will start truncating silently for the agent as it grows.`,
      recommendation:
        "Start distilling now: fold older detail into memory/*.md daily files before truncation begins.",
      evidence: [{ type: "path", path: "MEMORY.md" }],
      targetPaths: [{ path: "MEMORY.md" }],
      fixPrompt:
        "Trim MEMORY.md below its injection cap by moving older or verbose entries into memory/*.md daily files. " +
        "Keep the durable summary intact.",
    });
  }

  // 4. MEMORY.md + lowercase memory.md coexisting: upstream treats the
  //    lowercase file as legacy repair input only.
  const entryNames = rootEntryNames(workspaceRoot);
  if (entryNames.has("MEMORY.md") && entryNames.has("memory.md")) {
    addCard({
      sourceKey: "det:memory-case",
      priority: "P1",
      category: "memory hygiene",
      title: "Both MEMORY.md and memory.md exist at the workspace root",
      summary:
        "OpenClaw injects MEMORY.md and treats lowercase memory.md as legacy repair input only — keeping both " +
        "invites divergent memories and confusion about which file the agent actually sees.",
      recommendation:
        "Merge any still-relevant content from memory.md into MEMORY.md (or memory/*.md daily files) and delete " +
        "the lowercase file.",
      evidence: [
        { type: "path", path: "MEMORY.md" },
        { type: "path", path: "memory.md" },
      ],
      targetPaths: [{ path: "memory.md" }],
      fixPrompt:
        "Merge still-relevant content from memory.md into MEMORY.md or memory/*.md, then delete memory.md. " +
        "OpenClaw only injects MEMORY.md; the lowercase file is legacy repair input.",
    });
  }

  // 5. BOOTSTRAP.md left over after onboarding: costs budget on setup-gated
  //    runs and the docs say to delete it after the ritual.
  if (onboarded && entryNames.has("BOOTSTRAP.md")) {
    addCard({
      sourceKey: "det:bootstrap-leftover",
      priority: "P2",
      category: "workspace state",
      title: "BOOTSTRAP.md is still present after setup",
      summary:
        "The one-time setup ritual is complete, but BOOTSTRAP.md still sits at the workspace root. OpenClaw's " +
        "own template says to delete it after the ritual.",
      recommendation: "Archive or delete BOOTSTRAP.md.",
      evidence: [{ type: "path", path: "BOOTSTRAP.md" }],
      targetPaths: [{ path: "BOOTSTRAP.md" }],
      fixPrompt:
        "Delete BOOTSTRAP.md from the workspace root (or move it into an archive folder) — setup is complete " +
        "and the file is no longer injected.",
    });
  }

  // 6. Skills prompt bloat — ESTIMATED cost against upstream's limits; fires
  //    only at >=85% so the estimation margin absorbs error. Scans the
  //    workspace skills root only (other skill roots are out of scope).
  //    An explicit 0 switches OpenClaw's listing off, so there is no bloat to
  //    estimate; it only needs a card when nothing else suggests skills.
  const skillsListingOff =
    skillsLimits.maxSkillsInPrompt === 0 || skillsLimits.maxSkillsPromptChars === 0;
  if (skillsListingOff && !skillResolverEnabled) {
    addCard({
      sourceKey: "det:skills-listing-off",
      priority: "P2",
      category: "skills",
      title: "OpenClaw's skills list is switched off and nothing suggests skills instead",
      summary:
        "A skills limit is set to 0, so the main agent's prompt names no skills, and gbrain's skill resolver " +
        "plugin is not enabled to suggest the ones that fit each message. The agent can still open a skill by " +
        "name or search for one, but it rarely does either unprompted.",
      recommendation:
        "Turn on gbrain's skill resolver (`gbrain setup openclaw --skill-loading shadow`, then `resolve` once " +
        "its numbers look right), or remove the 0 to bring the list back.",
      evidence: [
        {
          type: "text",
          text: skillsLimits.maxSkillsInPrompt === 0 ? "maxSkillsInPrompt: 0" : "maxSkillsPromptChars: 0",
        },
      ],
      targetPaths: [],
      fixPrompt:
        "Do not edit workspace files or openclaw.json for this. Report to the operator: the skills list is set " +
        "to 0 for the main agent and gbrain-skill-resolver is not enabled, so the agent is told about no skills. " +
        "Suggest enabling the resolver or removing the 0.",
    });
  }
  const maxSkillsInPrompt =
    Number(skillsLimits.maxSkillsInPrompt) > 0
      ? Number(skillsLimits.maxSkillsInPrompt)
      : kDoctorSkillsMaxInPrompt;
  const maxSkillsPromptChars =
    Number(skillsLimits.maxSkillsPromptChars) > 0
      ? Number(skillsLimits.maxSkillsPromptChars)
      : kDoctorSkillsMaxPromptChars;
  const { skills, truncated: skillsScanTruncated } = skillsListingOff
    ? { skills: [], truncated: false }
    : scanWorkspaceSkills(workspaceRoot, { maxVisitedDirents: skillsScanMaxVisitedDirents });
  if (skills.length > 0) {
    const estimatedChars = skills.reduce(
      (sum, skill) =>
        sum +
        kDoctorSkillPromptOverheadChars +
        skill.name.length +
        skill.description.length +
        skill.location.length,
      0,
    );
    const overCount = skills.length >= maxSkillsInPrompt;
    const overChars = estimatedChars >= maxSkillsPromptChars;
    const nearCount = skills.length >= Math.floor(maxSkillsInPrompt * kSkillsNearLimitRatio);
    const nearChars = estimatedChars >= Math.floor(maxSkillsPromptChars * kSkillsNearLimitRatio);
    if (overCount || overChars || nearCount || nearChars) {
      const longest = [...skills]
        .sort((a, b) => b.description.length - a.description.length)
        .slice(0, 3);
      // Distinct keys for the P2 nudge and the P1 escalation (fix wave F109):
      // one key meant dismissing the near-limit warning permanently hid the
      // over-limit card — same doctrine as det:memory-budget:near/over. A
      // previously dismissed nudge resurfaces once under its new key.
      addCard({
        sourceKey: overCount || overChars ? "det:skills-bloat:over" : "det:skills-bloat:near",
        priority: overCount || overChars ? "P1" : "P2",
        category: "skills",
        title:
          overCount || overChars
            ? "Workspace skills exceed OpenClaw's prompt budget"
            : "Workspace skills are approaching OpenClaw's prompt budget",
        summary:
          `~${skills.length} workspace skills at an estimated ${formatChars(estimatedChars)} of prompt cost ` +
          `(limits: ${maxSkillsInPrompt} skills / ${formatChars(maxSkillsPromptChars)}). Past the limit, ` +
          `OpenClaw shortens or drops skill descriptions — degrading the agent's skill selection.` +
          (skillsScanTruncated ? " (Scan hit its safety cap; the real count is higher.)" : ""),
        recommendation:
          "Shorten the longest skill descriptions (they are pure prompt cost) and remove unused skills. " +
          "Estimate only — `openclaw skills check` on the agent is authoritative.",
        evidence: longest.map((skill) => ({
          type: "text",
          text: sanitize(
            `skills/${skill.location}: description ${skill.description.length} chars`,
            { maxChars: kDisplayTextMaxChars },
          ),
        })),
        targetPaths: longest.map((skill) => ({
          path: `skills/${skill.location}/SKILL.md`,
        })),
        fixPrompt:
          "Shorten the longest SKILL.md frontmatter descriptions under skills/ (keep them one concise sentence) " +
          "and delete skills that are no longer used. Do not change skill behavior.",
      });
    }
  }

  // 6b. Config files AlphaClaw refuses to rewrite (fix wave PR 7). The
  //     fail-closed readers surface `config_unreadable` on writes; this card
  //     is the durable, operator-facing recovery path. It reads BYTES only —
  //     size, mtime, the JSON parse error position, and the list of backup
  //     siblings — and never tries to parse or repair the file itself.
  for (const probe of kConfigUnreadableProbes) {
    const root = probe.root === "workspace" ? workspaceRoot : managedRoot;
    if (!root) continue;
    const filePath = path.join(root, probe.relativePath);
    const report = probeUnreadableJsonFile(filePath, probe.validate, probe.schemaError);
    if (!report) continue;
    const backups = listBackupSiblings(filePath);
    addCard({
      sourceKey: `det:config-unreadable:${probe.relativePath}`,
      priority: "P1",
      category: "config",
      title: `${probe.relativePath} cannot be parsed — AlphaClaw refuses to rewrite it`,
      summary:
        `${probe.relativePath} exists (${report.sizeBytes} bytes, modified ${report.mtimeIso}) but is not JSON ` +
        `AlphaClaw can parse: ${report.reason}. ${probe.consequence} Every dashboard/agent action that would ` +
        `rewrite this file now answers \`config_unreadable\` instead of rebuilding it from defaults.`,
      recommendation:
        (backups.length
          ? `Restore a backup sibling (${backups.join(", ")}) or fix the JSON by hand`
          : "Fix the JSON by hand (compare against git history if the workspace is synced)") +
        `, then retry the action. ${probe.recovery}`,
      evidence: [
        {
          type: "text",
          text: sanitize(
            `${probe.relativePath}: ${report.sizeBytes} bytes, mtime ${report.mtimeIso}, ${report.reason}`,
            { maxChars: kDisplayTextMaxChars },
          ),
        },
        ...backups.map((name) => ({
          type: "text",
          text: sanitize(`backup candidate: ${name}`, { maxChars: kDisplayTextMaxChars }),
        })),
      ],
      targetPaths: probe.root === "workspace" ? [{ path: probe.relativePath }] : [],
      fixPrompt: probe.root === "workspace"
        ? `${probe.relativePath} is not valid JSON (${report.reason}). Repair the syntax in place without dropping any keys; do not recreate the file from scratch.`
        : undefined,
    });
  }

  // 7. Hourly git sync disabled: agent work is not being persisted/backed up.
  try {
    const syncStatePath = path.join(managedRoot, "cron", "system-sync.json");
    if (fs.existsSync(syncStatePath)) {
      const syncState = JSON.parse(fs.readFileSync(syncStatePath, "utf8"));
      if (syncState?.enabled === false && !isGitSyncOff(process.env)) {
        addCard({
          sourceKey: "det:git-sync-disabled",
          priority: "P1",
          category: "workspace state",
          title: "Hourly git sync is disabled — agent work is not being persisted",
          summary:
            "cron/system-sync.json has enabled:false, so workspace changes are no longer committed and pushed. " +
            "On an ephemeral container, unpushed work is lost on redeploy.",
          recommendation:
            "Re-enable the repo sync schedule from the General tab (or set enabled:true in cron/system-sync.json) " +
            "unless this is intentionally paused.",
          // Text evidence, not a path: the file lives in the managed root,
          // outside workspaceRoot — a path entry would be refused a snippet
          // by the workspace containment and dead-link in browse.
          evidence: [
            {
              type: "text",
              text: "<OPENCLAW_DIR>/cron/system-sync.json — enabled: false",
            },
          ],
          targetPaths: [],
          fixPrompt:
            "Re-enable AlphaClaw's hourly git sync: set enabled to true in cron/system-sync.json under the " +
            "OpenClaw directory, then confirm the next hourly commit lands.",
        });
      }
    }
  } catch {
    // unreadable sync state: no card — the git-sync path has its own alerts
  }

  // 7b. Git sync blocked or behind (issue #140). Source keys are scoped to
  // the episode, so dismissing one blocked episode never hides the next.
  const gitSyncStatus = managedRoot
    ? readGitSyncStatus({ statusPath: resolveGitSyncStatusPath(managedRoot), fsModule: fs })
    : null;
  if (gitSyncStatus) {
    const codeInfo = getGitSyncCode(gitSyncStatus.code);
    if (isGitSyncFailureAlertable(gitSyncStatus, nowMs)) {
      const stale = gitSyncStatus.staleState;
      const reason = describeGitSyncFailure(gitSyncStatus);
      const secondWriter = gitSyncStatus.code === "merge_conflict";
      addCard({
        sourceKey: `det:git-sync-blocked:${gitSyncStatus.code}:${gitSyncStatus.firstFailureAt}`,
        priority: secondWriter ? "P2" : "P1",
        category: "workspace state",
        title: `${codeInfo.headline} — workspace changes are not being backed up`,
        summary:
          `The scheduled git sync has not completed since ${gitSyncStatus.firstFailureAt} ` +
          `(${gitSyncStatus.consecutiveFailures} run(s), code ${gitSyncStatus.code}). ` +
          (reason ? `${sanitize(reason, { maxChars: kDisplayTextMaxChars })} ` : "") +
          "On an ephemeral container, unpushed work is lost on redeploy.",
        recommendation: codeInfo.action || "Check the git sync log.",
        evidence: [
          {
            type: "text",
            text: sanitize(String(gitSyncStatus.detail || gitSyncStatus.code), {
              maxChars: kDisplayTextMaxChars,
            }),
          },
          ...(stale?.marker
            ? [{
              type: "text",
              text: `.git/${stale.marker}, ${Number.isFinite(stale.ageSeconds) ? `${stale.ageSeconds}s old` : "age unknown"}; ` +
                (stale.owners?.length
                  ? `live git process: ${stale.owners.map((owner) => `pid ${owner.pid}`).join(", ")}`
                  : "no live git process in the repo"),
            }]
            : []),
        ],
        targetPaths: [],
        fixPrompt: secondWriter
          ? "AlphaClaw's git sync is holding because another writer pushed conflicting changes to the OpenClaw " +
            "directory's repository. Do not merge, rebase, reset, stash or force push: picking which writer owns " +
            "the repository is the user's decision. Run `git status` and `git log --oneline -5 origin/HEAD` in the " +
            "OpenClaw directory, tell the user which other writer is pushing and which files conflict, and list " +
            "the options in this card's recommendation."
          : "AlphaClaw's scheduled git sync is failing (code " + gitSyncStatus.code + "). " +
            "In the OpenClaw directory, inspect `git status`. Never delete files, reset, or force push. " +
            "If a rebase or merge is in progress and no git process is still running in the repo, " +
            "finish it (or abort it if it cannot be finished) and report what you did; if a git process " +
            "is still running, wait and report instead. " +
            "Then run `alphaclaw git-sync --message \"recover sync\"` and confirm it completes.",
      });
    }
    const behind = gitSyncStatus.liveTreeBehind;
    if (
      isGitSyncSuccess(gitSyncStatus.outcome) &&
      behind?.since &&
      (Number(behind.runs) || 0) >= (getGitSyncCode("live_tree_behind").notifyAfter || 1)
    ) {
      addCard({
        sourceKey: `det:git-sync-live-tree-behind:${behind.since}`,
        priority: "P2",
        category: "workspace state",
        title: "Git sync pushes, but this box is behind GitHub",
        summary:
          `Since ${behind.since}, local edits block fast-forwarding the .openclaw checkout to what was pushed. ` +
          "Backups still land on GitHub; files on this box do not get upstream changes.",
        recommendation: getGitSyncCode("live_tree_behind").action,
        evidence: (behind.paths || []).slice(0, 5).map((blockingPath) => ({
          type: "text",
          text: sanitize(`blocking: ${blockingPath}`, { maxChars: kDisplayTextMaxChars }),
        })),
        targetPaths: [],
      });
    }
    const heldBack = gitSyncStatus.heldBack;
    if (heldBack?.since && Array.isArray(heldBack.paths) && heldBack.paths.length > 0) {
      addCard({
        sourceKey: `det:git-sync-held-back:${heldBack.since}`,
        priority: "P2",
        category: "workspace state",
        title: "Git sync is holding back large new files — they are not backed up",
        summary:
          `Since ${heldBack.since}, ${heldBack.paths.length} new path(s) over the sync's size limit have been left out of every commit. ` +
          "Everything else is still pushed.",
        recommendation: getGitSyncCode("held_back").action,
        evidence: heldBack.paths.slice(0, 5).map((entry) => ({
          type: "text",
          text: sanitize(`held back: ${entry.path} (${Math.max(0.1, (Number(entry.bytes) || 0) / (1024 * 1024)).toFixed(1)} MB)`, {
            maxChars: kDisplayTextMaxChars,
          }),
        })),
        targetPaths: [],
      });
    }
    const nestedRepos = gitSyncStatus.nestedRepos;
    if (nestedRepos?.since && Array.isArray(nestedRepos.paths) && nestedRepos.paths.length > 0) {
      addCard({
        sourceKey: `det:git-sync-nested-repo:${nestedRepos.since}`,
        priority: "P2",
        category: "workspace state",
        title: "Git sync is not backing up nested git repositories",
        summary:
          `Since ${nestedRepos.since}, ${nestedRepos.paths.length} nested git repository path(s) have been left out of every commit. ` +
          "Everything else, including files the backup already tracks inside them, is still pushed.",
        recommendation: getGitSyncCode("nested_repo").action,
        evidence: nestedRepos.paths.slice(0, 5).map((entry) => ({
          type: "text",
          text: sanitize(`${entry.kind === "pointer" ? "pointer only" : "separate repository"}: ${entry.path}`, {
            maxChars: kDisplayTextMaxChars,
          }),
        })),
        targetPaths: [],
      });
    }
    if (gitSyncStatus.lock === "unavailable") {
      addCard({
        sourceKey: "det:git-sync-lock-unavailable",
        priority: "P2",
        category: "workspace state",
        title: "Git sync runs without the shared writer lock",
        summary:
          "The last git sync could not take alphaclaw-writer.lock (no usable flock binary), " +
          "so scripts that queue on that lock cannot coordinate with it.",
        recommendation: "Install util-linux (flock) in the runtime image.",
        evidence: [{ type: "text", text: "git-sync-status.json — lock: unavailable" }],
        targetPaths: [],
      });
    }
  }

  const containerMemoryCard = buildContainerMemoryCard(memoryTrend?.container);
  if (containerMemoryCard) addCard(containerMemoryCard);
  for (const card of buildDiskSpaceCards(diskSpace, { sanitize })) addCard(card);
  for (const card of buildRelayCards(relayStatus, { sanitize })) addCard(card);
  for (const card of buildRequiredPluginsCards(requiredPluginsStatus, { sanitize })) addCard(card);
  for (const card of buildToolsMissingCard(toolInventory, { sanitize })) addCard(card);

  const nodeOptionsSignalCard = buildNodeOptionsSignalCard(nodeOptionsSignalCollisions);
  if (nodeOptionsSignalCard) addCard(nodeOptionsSignalCard);

  const gatewayBindCard = buildGatewayBindCard(gatewayBind);
  if (gatewayBindCard) addCard(gatewayBindCard);

  for (const card of buildPromptFilesCards(promptFiles)) addCard(card);

  // 8. Gateway memory-leak trend (runtime data via the watchdog's cached
  //    snapshot; null when the monitor is off/absent → no card, fail-soft).
  //    Episode-scoped sourceKeys: dismissing one false-positive episode must
  //    never silence a future real leak, while re-scans inside the SAME
  //    episode stay dismissal-suppressed. Emission is exclusive by severity —
  //    critical REPLACES the P1 card, never duplicates it — and the severity
  //    suffix keeps "dismissing mild never suppresses severe". Numbers come
  //    from our own detector; no gateway-echoed strings enter any field.
  if (memoryTrend && typeof memoryTrend === "object") {
    const episodeId = kEpisodeIdPattern.test(String(memoryTrend.episodeId || ""))
      ? memoryTrend.episodeId
      : null;
    const statsLine = () => {
      const worker = memoryTrend.rssBasis === "worker";
      const cap = memoryTrend.effectiveCapMb
        ? ` of its ${memoryTrend.effectiveCapMb}MB ${worker ? "gateway" : "group"} RSS budget`
        : "";
      const slope =
        memoryTrend.slopeMbPerHour != null
          ? `, rising ~${memoryTrend.slopeMbPerHour} MB/h`
          : "";
      const split = describeMemorySplit(memoryTrend.evidence);
      return `${worker ? "Gateway worker" : "Gateway group"} RSS is ${memoryTrend.rssMb ?? "?"}MB${cap}${slope}. ${split ? `${split} ` : ""}${describeMemoryEvidence(memoryTrend.evidence)} ${describeMemoryBudget(memoryTrend)}`;
    };
    const buildLeakFixPrompt = () =>
      "Diagnose measured gateway process-group memory growth. " +
      "(1) Read `alphaclaw admin GET /api/watchdog/resources`: compare gateway worker RSS, " +
      "child-process RSS/count, gateway-reported main-thread heap/external memory, PSS and container usage. " +
      "Keep measurement scope, freshness and missing evidence explicit. RSS growth alone does not establish a V8 leak. " +
      "(2) Use the attribution and frozen episode evidence to choose the next investigation: " +
      "post-major-GC heap floors for possible retention, child count/RSS for process growth, " +
      "or co-sampled external memory. Session ownership/activity remains unknown unless independently available. " +
      "(3) Inspect relevant plugin, session and queue logs only after identifying the growing scope. " +
      "(4) Group RSS budgets are policy thresholds; do not raise the heap or kill child processes from an RSS sum. " +
      "(5) A Watchdog-tab restart can mitigate gateway group growth under pressure; preserve and continue the diagnosis.";
    if (memoryTrend.state === "critical" && episodeId) {
      addCard({
        sourceKey: `det:gateway-memory-leak-critical:${episodeId}`,
        priority: "P0",
        category: "workspace state",
        title: "Gateway worker memory critical",
        summary:
          `${statsLine()} The gateway worker met every critical gate: a sustained rise, memory at 90% of its budget or the V8 heap at 70% of its limit, and a heap signal (heap near its limit, rising post-GC floors, or the worker filling the container). Check sample availability before acting.`,
        recommendation:
          "Mitigate now (restart the gateway from the Watchdog tab, or enable auto-restart in Watchdog settings), " +
          "then diagnose the growing memory scope and preserve the evidence.",
        evidence: [
          {
            type: "text",
            text: `memory trend: ${statsLine()} projected group-budget crossing ${memoryTrend.projectedExhaustionAt || "unknown"} (episode ${episodeId})`,
          },
        ],
        targetPaths: [],
        fixPrompt: buildLeakFixPrompt(),
      });
    } else if (memoryTrend.state === "leak_suspected" && episodeId) {
      addCard({
        sourceKey: `det:gateway-memory-leak:${episodeId}`,
        priority: "P1",
        category: "workspace state",
        title: "Gateway process-group memory rising steadily",
        summary:
          `${statsLine()} Per-bucket RSS floors have risen for a sustained window — ` +
          "confirming group growth while attribution identifies the available explanation.",
        recommendation:
          "Diagnose before it becomes critical: confirm the trend on the Watchdog tab's Resources card, " +
          "then work through the fix prompt's runbook.",
        evidence: [
          {
            type: "text",
            text: `memory trend: ${statsLine()}${memoryTrend.projectedExhaustionAt ? ` projected group-budget crossing ${memoryTrend.projectedExhaustionAt}` : ""} (episode ${episodeId})`,
          },
        ],
        targetPaths: [],
        fixPrompt: buildLeakFixPrompt(),
      });
    } else if (
      memoryTrend.lastEpisodeSummary &&
      kEpisodeIdPattern.test(String(memoryTrend.lastEpisodeSummary.episodeId || "")) &&
      // Strict gate, both bounds: endedAt must round-trip as exact ISO (lenient
      // Date.parse accepts paren-comment payloads that would land verbatim in
      // card copy) and must not be in the future (a future date would keep the
      // card alive indefinitely via a negative age).
      (() => {
        const parsed = Date.parse(String(memoryTrend.lastEpisodeSummary.endedAt || ""));
        return (
          Number.isFinite(parsed) &&
          new Date(parsed).toISOString() === memoryTrend.lastEpisodeSummary.endedAt &&
          parsed <= Date.now() &&
          Date.now() - parsed < kRecentLeakEpisodeWindowMs
        );
      })()
    ) {
      // Post-restart evidence card: after a mitigation restart or OOM the
      // live trend is the REPLACEMENT process's warm-up — without this card
      // the episode would never surface in a scan.
      const summary = memoryTrend.lastEpisodeSummary;
      addCard({
        sourceKey: `det:gateway-memory-leak-recent:${summary.episodeId}`,
        priority: "P2",
        category: "workspace state",
        title: "A gateway memory-growth episode ended recently",
        summary:
          `A memory-growth episode ended at ${summary.endedAt} (peak ${summary.peakRssMb ?? "?"}MB` +
          `${summary.slopeMbPerHour != null ? `, ~${summary.slopeMbPerHour} MB/h` : ""}, ` +
          `${
            summary.reason === "process_exited"
              ? "ended by a gateway restart/exit"
              : summary.reason === "detection_disabled"
                ? "detection was turned off mid-episode"
                : summary.reason === "basis_changed"
                  ? "ended when the measured process changed between the gateway worker and the whole process group"
                  : "recovered on its own"
          }). ` +
          `${describeMemoryEvidence(summary.evidence)} ${describeMemoryBudget(summary)}`,
        recommendation:
          "Watch the Resources card over the next hours; if the climb resumes, run the memory attribution runbook via " +
          "\"Ask agent to fix\" on the new episode's card.",
        evidence: [
          {
            type: "text",
            text: `last episode: ${summary.episodeId} pid ${summary.pid ?? "?"} peak ${summary.peakRssMb ?? "?"}MB ended ${summary.endedAt} (${summary.reason})`,
          },
        ],
        targetPaths: [],
        fixPrompt: buildLeakFixPrompt(),
      });
    }
  }

  // Plugin API mismatch (issue #76 A4): a plugin built for a newer plugin API
  // than the running OpenClaw build exposes is skipped by the loader — a
  // silently swapped or lagging tree (installedDiverged) is the usual reason.
  // Evidence is read from the latest persisted doctor run; the sourceKey
  // carries the host version so a dismissal of one mismatch never hides the
  // next build's.
  const pluginApi = detectPluginApiMismatch(readLatestDoctorRun);
  if (pluginApi) {
    const requires = pluginApi.requires || "unknown";
    const host = pluginApi.host || "unknown";
    addCard({
      sourceKey: `det:plugin-api-mismatch:${host}`,
      priority: "P1",
      category: "config",
      title: "A plugin requires a newer plugin API than this OpenClaw build exposes",
      summary:
        `The doctor output reports a plugin that requires plugin API >=${requires} while this host exposes ${host}; ` +
        "OpenClaw skips such a plugin at startup, so its channels or tools are silently missing. " +
        "This usually means the plugin was installed by a newer OpenClaw build than the one AlphaClaw pins.",
      recommendation:
        "Deploy an AlphaClaw release that pins an OpenClaw build whose plugin API satisfies the plugin, or remove the " +
        "plugin from openclaw.json (plugins.*).",
      evidence: [
        {
          type: "text",
          text: sanitize(pluginApi.matchedLine).slice(0, kDisplayTextMaxChars),
        },
        ...(pluginApi.runId
          ? [{ type: "text", text: `source: doctor run #${pluginApi.runId}` }]
          : []),
      ],
      targetPaths: [],
      fixPrompt:
        "Do not edit workspace files for this. Report to the operator: a plugin requires plugin API " +
        `>=${requires} but the running OpenClaw build exposes ${host}, so the plugin is skipped at startup. ` +
        "Suggest deploying an AlphaClaw release that pins a newer OpenClaw, or removing the plugin from openclaw.json plugins.*.",
    });
  }

  // The pin boundary (gate_rev=2 d1): AlphaClaw only runs the OpenClaw its
  // package.json pins. A different installed version, or one that cannot be
  // read, means the image did not install the pin — a broken or stale deploy,
  // never a version choice. A deliberate hold the deployment declares is state
  // "held" and gets no card; a declared hold that does not cover the install
  // says why. The sourceKey carries the installed version so a dismissal of
  // one divergence never hides the next.
  if (openclawPin?.state === "diverged") {
    const holdRejection = describeHoldRejection(openclawPin);
    addCard({
      sourceKey: `det:openclaw-pin-diverged:${openclawPin.installed}`,
      priority: "P1",
      category: "config",
      title: "The installed OpenClaw is not the version this AlphaClaw pins",
      summary:
        `OpenClaw ${openclawPin.installed} is installed, but this AlphaClaw release pins ${openclawPin.pinned}. ` +
        "AlphaClaw's migrations, CLI calls and compatibility checks are written for the pinned version, so a " +
        "different build can fail in ways nothing else reports. " +
        (holdRejection || "The install is broken or stale."),
      recommendation:
        "Redeploy or reinstall this AlphaClaw release so its pinned OpenClaw is installed. Do not install a " +
        "different OpenClaw version by hand.",
      evidence: [
        { type: "text", text: `installed: ${openclawPin.installed}` },
        { type: "text", text: `pinned: ${openclawPin.pinned}` },
        ...(openclawPin.held ? [{ type: "text", text: `held by the deployment: ${openclawPin.held}` }] : []),
      ],
      targetPaths: [],
      fixPrompt:
        "Do not edit workspace files for this. Report to the operator: the installed OpenClaw " +
        `${openclawPin.installed} is not the ${openclawPin.pinned} this AlphaClaw pins. Suggest redeploying or ` +
        "reinstalling AlphaClaw so the pinned version is restored.",
    });
  } else if (openclawPin?.state === "unreadable") {
    addCard({
      sourceKey: "det:openclaw-version-unreadable",
      priority: "P1",
      category: "config",
      title: "AlphaClaw cannot read the installed OpenClaw version",
      summary:
        `This AlphaClaw release pins OpenClaw ${openclawPin.pinned}, but the installed package's version could not ` +
        "be read: node_modules/openclaw is missing or its package.json is unreadable. AlphaClaw cannot confirm it " +
        "is running the pinned build.",
      recommendation:
        "Redeploy or reinstall this AlphaClaw release so its pinned OpenClaw is installed completely.",
      evidence: [
        { type: "text", text: "installed: unreadable" },
        { type: "text", text: `pinned: ${openclawPin.pinned}` },
      ],
      targetPaths: [],
      fixPrompt:
        "Do not edit workspace files for this. Report to the operator: AlphaClaw cannot read the installed " +
        `OpenClaw version (pinned ${openclawPin.pinned}). Suggest redeploying or reinstalling AlphaClaw.`,
    });
  }

  return cards;
};

module.exports = {
  buildDeterministicCards,
  detectPluginApiMismatch,
  isSkillResolverEnabled,
  kPluginApiMismatchPattern,
};
