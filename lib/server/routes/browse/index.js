const path = require("path");
const { runGitSyncCli } = require("../../git-sync-runner");
const { getBoxLock, requestBoxLockWaitMs, sendIfBoxLocked, kBoxLockHttpMaxWaitMs } = require("../../box-lock");
const { createRequestAbortSignal } = require("../../utils/request-abort");
const { redactSecretText } = require("../../utils/redact");
const { kLockedBrowsePaths, kProtectedBrowsePaths } = require("../../constants");
const {
  kDefaultTreeDepth,
  kMaxTreeDepth,
  kIgnoredDirectoryNames,
  kCommitHistoryLimit,
} = require("./constants");
const {
  normalizePolicyPath,
  isUsageLedgerBrowsePath,
  isTraceStateBrowsePath,
  isConfiguredTraceAncestorAbsolutePath,
  isSecretBearingBrowsePath,
  isProtectedBrowseRootDir,
  isDeniedBrowseMutationPath,
  resolveSafePath,
  toRelativePath,
  matchesPolicyPath,
  containsPolicyPath,
  directoryContainsPolicyPath,
} = require("./path-utils");
const { shouldRequireRestartForBrowsePath } = require("./restart-rules");
const { writeFileAtomic } = require("../../utils/safe-file");
const { logRejectedInput } = require("../../utils/input-audit");
const {
  isLikelyBinaryFile,
  getImageMimeType,
  getAudioMimeType,
  isSqliteFilePath,
} = require("./file-helpers");
const { readSqliteSummary, readSqliteTableData } = require("./sqlite");
const {
  runGitCommand,
  runGitCommandWithExitCode,
  parseGithubRepoSlug,
  normalizeChangedPath,
  parseBranchTracking,
} = require("./git");
const { wrapAsync } = require("../../utils/wrap-async");

const kNameCollator = new Intl.Collator();

const registerBrowseRoutes = ({
  app,
  fs,
  kRootDir,
  restartRequiredState = null,
  runGitSync = runGitSyncCli,
}) => {
  // Canonicalize the root once so tree/relative paths agree with the
  // canonical absolute paths resolveSafePath returns (the configured root may
  // itself sit behind a symlink, e.g. /tmp on macOS).
  const kRootResolved = (() => {
    const lexicalRoot = path.resolve(kRootDir);
    if (!fs.existsSync(lexicalRoot)) {
      fs.mkdirSync(lexicalRoot, { recursive: true });
    }
    try {
      return fs.realpathSync(lexicalRoot);
    } catch {
      return lexicalRoot;
    }
  })();
  const kRootWithSep = `${kRootResolved}${path.sep}`;
  const kRootDisplayName = "kRootDir/.openclaw";
  if (app?.locals) {
    app.locals.browseRootDir = kRootResolved;
    app.locals.browseFs = fs;
  }

  const resolvePathInRoot = (inputPath) =>
    resolveSafePath(inputPath, kRootResolved, kRootWithSep, kRootDisplayName, {
      fsModule: fs,
    });

  const rejectAgentSecretRead = (req, res, resolvedPath, rawValue) => {
    if (req?.alphaclawActor?.type !== "agent") return false;
    if (!isSecretBearingBrowsePath(resolvedPath.relativePath, { rootDir: kRootResolved, fsModule: fs })) return false;
    logRejectedInput({
      req,
      field: "path",
      reason: "agent_secret_read",
      value: rawValue ?? "",
    });
    res.status(403).json({
      ok: false,
      error: "Secret-bearing paths are not available to the agent.",
      code: "denied",
    });
    return true;
  };

  const rejectAgentDeniedMutation = (req, res, resolvedPath, rawValue) => {
    if (req?.alphaclawActor?.type !== "agent") return false;
    if (!isDeniedBrowseMutationPath(resolvedPath.relativePath, { rootDir: kRootResolved, fsModule: fs })) return false;
    logRejectedInput({
      req,
      field: "path",
      reason: "agent_denied_mutation",
      value: rawValue ?? "",
    });
    res.status(403).json({
      ok: false,
      error: "Config and secret-bearing paths are not available to the agent.",
      code: "denied",
    });
    return true;
  };

  // The root itself ("" / "." / "/") is never a mutation target: the old
  // delete handler resolved it to the state dir and rm -rf'd everything
  // (fix wave F147).
  const rejectRootPath = (req, res, resolvedPath, rawValue) => {
    if (String(resolvedPath.relativePath || "").trim()) return false;
    logRejectedInput({ req, field: "path", reason: "root_path", value: rawValue ?? "" });
    res.status(400).json({ ok: false, error: "path is required" });
    return true;
  };

  const rejectPolicyPath = (req, res, { reason, value, error }) => {
    logRejectedInput({ req, field: "path", reason, value });
    return res.status(403).json({ ok: false, error });
  };

  // Ancestor-aware locked/protected check for move and delete: lexical first,
  // then (for a directory) an on-disk walk for any protected entry inside.
  const targetCarriesPolicyPath = (resolvedPath) => {
    const normalized = normalizePolicyPath(resolvedPath.relativePath);
    if (
      containsPolicyPath(kLockedBrowsePaths, normalized) ||
      containsPolicyPath(kProtectedBrowsePaths, normalized) ||
      isProtectedBrowseRootDir(normalized) ||
      isUsageLedgerBrowsePath(normalized) ||
      isTraceStateBrowsePath(resolvedPath.relativePath, { rootDir: kRootResolved, fsModule: fs }) ||
      isConfiguredTraceAncestorAbsolutePath(resolvedPath.absolutePath, { fsModule: fs })
    ) {
      return { contains: true, reason: "locked_or_protected" };
    }
    let isDirectory = false;
    try {
      isDirectory = fs.statSync(resolvedPath.absolutePath).isDirectory();
    } catch {}
    if (!isDirectory) return { contains: false };
    const walked = directoryContainsPolicyPath({
      fsModule: fs,
      absoluteDir: resolvedPath.absolutePath,
      rootResolved: kRootResolved,
      policyPathSets: [kLockedBrowsePaths, kProtectedBrowsePaths],
    });
    return walked.contains ? { contains: true, reason: walked.reason } : { contains: false };
  };

  // Restart-required is recorded SERVER-side, only after the fs operation
  // succeeded, so every tab and the agent actor see the same banner (F152).
  const markRestartIfNeeded = (...relativePaths) => {
    const required = relativePaths.some((relativePath) =>
      shouldRequireRestartForBrowsePath(relativePath),
    );
    if (required && typeof restartRequiredState?.markRequired === "function") {
      try {
        restartRequiredState.markRequired("browse_edit");
      } catch (error) {
        console.warn(`[browse] could not persist restart-required: ${error?.message || error}`);
      }
    }
    return required;
  };

  const readVisibleDirectoryEntries = async (absolutePath) =>
    (await fs.promises.readdir(absolutePath, { withFileTypes: true }))
      .filter((entry) => {
        if (entry.isDirectory() && kIgnoredDirectoryNames.has(entry.name)) {
          return false;
        }
        return entry.isDirectory() || entry.isFile();
      });

  // Reads one directory at a time without blocking the server: the Setup UI
  // asks for the tree on every page load, and a large state directory on a
  // cold disk takes seconds.
  const buildFolderNode = async (absolutePath, depthRemaining) => {
    const node = {
      type: "folder",
      name: path.basename(absolutePath),
      path: toRelativePath(absolutePath, kRootResolved),
      children: [],
    };
    const entries = await readVisibleDirectoryEntries(absolutePath);
    if (depthRemaining <= 0) return { ...node, truncated: entries.length > 0 };
    for (const entry of entries) {
      const entryPath = path.join(absolutePath, entry.name);
      if (!entry.isDirectory()) {
        node.children.push({ type: "file", name: entry.name, path: toRelativePath(entryPath, kRootResolved) });
        continue;
      }
      try {
        node.children.push(await buildFolderNode(entryPath, depthRemaining - 1));
      } catch (error) {
        // Deleted since its parent was read.
        if (error?.code !== "ENOENT") throw error;
      }
    }
    node.children.sort((leftNode, rightNode) => {
      if (leftNode.type !== rightNode.type) {
        return leftNode.type === "folder" ? -1 : 1;
      }
      return kNameCollator.compare(leftNode.name, rightNode.name);
    });
    return node;
  };

  app.get("/api/browse/tree", wrapAsync(async (req, res) => {
    const depthValue = Number.parseInt(String(req.query.depth || ""), 10);
    const requestedDepth =
      Number.isFinite(depthValue) && depthValue > 0
        ? depthValue
        : kDefaultTreeDepth;
    const depth = Math.min(requestedDepth, kMaxTreeDepth);
    const requestedPath = String(req.query.path || "").trim();
    try {
      const resolvedPath = requestedPath
        ? resolvePathInRoot(requestedPath)
        : { ok: true, absolutePath: kRootResolved };
      if (!resolvedPath.ok) {
        return res.status(400).json({ ok: false, error: resolvedPath.error });
      }
      const stats = await fs.promises.stat(resolvedPath.absolutePath);
      if (!stats.isDirectory()) {
        return res.status(400).json({ ok: false, error: "Path is not a folder" });
      }
      const tree = await buildFolderNode(resolvedPath.absolutePath, depth);
      return res.json({ ok: true, root: tree });
    } catch (error) {
      return res.status(500).json({
        ok: false,
        error: error.message || "Could not build file tree",
      });
    }
  }));

  app.get("/api/browse/read", (req, res) => {
    const resolvedPath = resolvePathInRoot(req.query.path);
    if (!resolvedPath.ok) {
      return res.status(400).json({ ok: false, error: resolvedPath.error });
    }
    if (rejectAgentSecretRead(req, res, resolvedPath, req.query.path)) return;
    if (isTraceStateBrowsePath(resolvedPath.relativePath, { rootDir: kRootResolved, fsModule: fs })) {
      return rejectPolicyPath(req, res, {
        reason: "trace_state_protected",
        value: req.query.path,
        error: "Trace key and state paths are not readable from the explorer.",
      });
    }

    try {
      const stats = fs.statSync(resolvedPath.absolutePath);
      if (!stats.isFile()) {
        return res.status(400).json({ ok: false, error: "Path is not a file" });
      }
      if (isSqliteFilePath(resolvedPath.absolutePath)) {
        const sqliteSummary = readSqliteSummary(resolvedPath.absolutePath);
        return res.json({
          ok: true,
          path: resolvedPath.relativePath,
          kind: "sqlite",
          sqliteSummary,
          content: "",
        });
      }
      // Size gates: base64-inlining a large media file materializes ~1.33x
      // its size as a JS string (twice, after res.json) — a direct OOM vector
      // on small instances. Oversized files get 413 instead of a preview.
      const kMaxTextPreviewBytes = 5 * 1024 * 1024;
      const kMaxMediaPreviewBytes = 20 * 1024 * 1024;
      const fileSizeBytes = (() => {
        try {
          return fs.statSync(resolvedPath.absolutePath).size;
        } catch {
          return 0;
        }
      })();
      const tooLarge = (limit) => fileSizeBytes > limit;
      const audioMimeType = getAudioMimeType(resolvedPath.absolutePath);
      if (audioMimeType) {
        if (tooLarge(kMaxMediaPreviewBytes)) {
          return res
            .status(413)
            .json({ ok: false, error: "File too large to preview" });
        }
        const audioBytes = fs.readFileSync(resolvedPath.absolutePath);
        const audioDataUrl = `data:${audioMimeType};base64,${audioBytes.toString("base64")}`;
        return res.json({
          ok: true,
          path: resolvedPath.relativePath,
          kind: "audio",
          mimeType: audioMimeType,
          audioDataUrl,
          content: "",
        });
      }
      if (isLikelyBinaryFile(fs, resolvedPath.absolutePath)) {
        const imageMimeType = getImageMimeType(resolvedPath.absolutePath);
        if (!imageMimeType) {
          return res
            .status(400)
            .json({ ok: false, error: "Binary files are not editable" });
        }
        if (tooLarge(kMaxMediaPreviewBytes)) {
          return res
            .status(413)
            .json({ ok: false, error: "File too large to preview" });
        }
        const imageBytes = fs.readFileSync(resolvedPath.absolutePath);
        const imageDataUrl = `data:${imageMimeType};base64,${imageBytes.toString("base64")}`;
        return res.json({
          ok: true,
          path: resolvedPath.relativePath,
          kind: "image",
          mimeType: imageMimeType,
          imageDataUrl,
          content: "",
        });
      }
      if (tooLarge(kMaxTextPreviewBytes)) {
        return res
          .status(413)
          .json({ ok: false, error: "File too large to preview" });
      }
      const content = fs.readFileSync(resolvedPath.absolutePath, "utf8");
      return res.json({
        ok: true,
        path: resolvedPath.relativePath,
        kind: "text",
        content,
      });
    } catch (error) {
      return res
        .status(500)
        .json({ ok: false, error: error.message || "Could not read file" });
    }
  });

  app.get("/api/browse/download", (req, res) => {
    const resolvedPath = resolvePathInRoot(req.query.path);
    if (!resolvedPath.ok) {
      return res.status(400).json({ ok: false, error: resolvedPath.error });
    }
    if (rejectAgentSecretRead(req, res, resolvedPath, req.query.path)) return;
    if (isTraceStateBrowsePath(resolvedPath.relativePath, { rootDir: kRootResolved, fsModule: fs })) {
      return rejectPolicyPath(req, res, {
        reason: "trace_state_protected",
        value: req.query.path,
        error: "Trace key and state paths are not downloadable from the explorer.",
      });
    }
    try {
      const stats = fs.statSync(resolvedPath.absolutePath);
      if (!stats.isFile()) {
        return res.status(400).json({ ok: false, error: "Path is not a file" });
      }
      const fileName = path.basename(resolvedPath.relativePath || resolvedPath.absolutePath);
      return res.download(resolvedPath.absolutePath, fileName, (error) => {
        if (!error || res.headersSent) return;
        return res
          .status(500)
          .json({ ok: false, error: error.message || "Could not download file" });
      });
    } catch (error) {
      return res
        .status(500)
        .json({ ok: false, error: error.message || "Could not download file" });
    }
  });

  app.get("/api/browse/git-summary", wrapAsync(async (req, res) => {
    try {
      const envRepoSlug = parseGithubRepoSlug(
        process.env.GITHUB_WORKSPACE_REPO || "",
      );
      const statusResult = await runGitCommand(
        ["status", "--porcelain", "--branch", "--ignore-submodules=dirty"],
        kRootResolved,
      );
      if (!statusResult.ok) {
        if (/not a git repository/i.test(statusResult.error || "")) {
          return res.json({
            ok: true,
            isRepo: false,
            repoPath: kRootResolved,
          });
        }
        return res.status(500).json({
          ok: false,
          error: statusResult.error || "Could not read git status",
        });
      }

      const statusLines = statusResult.stdout
        .split("\n")
        .map((line) => line.trimEnd())
        .filter(Boolean);
      const branchLine = statusLines.find((line) => line.startsWith("##")) || "";
      const branchTracking = parseBranchTracking(branchLine);
      const branch = branchTracking.branch;
      const diffNumstatResult = await runGitCommand(
        ["diff", "--ignore-submodules=dirty", "--numstat", "HEAD"],
        kRootResolved,
      );
      const diffStatsByPath = new Map();
      if (diffNumstatResult.ok) {
        diffNumstatResult.stdout
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean)
          .forEach((line) => {
            const [addedRaw = "", deletedRaw = "", rawPath = ""] =
              line.split("\t");
            const normalizedPath = normalizeChangedPath(rawPath);
            if (!normalizedPath) return;
            const addedLines = Number.parseInt(addedRaw, 10);
            const deletedLines = Number.parseInt(deletedRaw, 10);
            diffStatsByPath.set(normalizedPath, {
              addedLines: Number.isFinite(addedLines) ? addedLines : null,
              deletedLines: Number.isFinite(deletedLines) ? deletedLines : null,
            });
          });
      }
      const changedFiles = statusLines
        .filter((line) => !line.startsWith("##"))
        .map((line) => {
          const rawStatus = line.slice(0, 2);
          const pathValue = normalizeChangedPath(line.slice(3));
          const stats = diffStatsByPath.get(pathValue) || {
            addedLines: null,
            deletedLines: null,
          };
          const statusKind =
            rawStatus === "??" || rawStatus.includes("A")
              ? "U"
              : rawStatus.includes("D")
                ? "D"
                : "M";
          return {
            status: rawStatus.trim() || "M",
            statusKind,
            path: pathValue,
            addedLines: stats.addedLines,
            deletedLines: stats.deletedLines,
          };
        });

      let repoSlug = envRepoSlug;
      if (!repoSlug) {
        const remoteResult = await runGitCommand(
          ["config", "--get", "remote.origin.url"],
          kRootResolved,
        );
        if (remoteResult.ok) {
          repoSlug = parseGithubRepoSlug(remoteResult.stdout || "");
        }
      }
      const repoUrl = repoSlug ? `https://github.com/${repoSlug}` : "";

      const logResult = await runGitCommand(
        [
          "log",
          "--pretty=format:%H%x09%h%x09%s%x09%ct",
          "-n",
          String(kCommitHistoryLimit),
        ],
        kRootResolved,
      );
      const commits = logResult.ok
        ? logResult.stdout
            .split("\n")
            .map((line) => line.trim())
            .filter(Boolean)
            .map((line) => {
              const [hash = "", shortHash = "", message = "", unixTs = "0"] =
                line.split("\t");
              return {
                hash,
                shortHash,
                message,
                timestamp: Number.parseInt(unixTs, 10) || 0,
                url: repoSlug && hash ? `${repoUrl}/commit/${hash}` : "",
              };
            })
        : [];

      return res.json({
        ok: true,
        isRepo: true,
        repoPath: kRootResolved,
        repoSlug,
        repoUrl,
        branch,
        upstreamBranch: branchTracking.upstreamBranch,
        hasUpstream: branchTracking.hasUpstream,
        upstreamGone: branchTracking.upstreamGone,
        aheadCount: branchTracking.aheadCount,
        behindCount: branchTracking.behindCount,
        syncState: branchTracking.syncState,
        isDirty: changedFiles.length > 0,
        changedFilesCount: changedFiles.length,
        changedFiles: changedFiles.slice(0, 16),
        commits,
      });
    } catch (error) {
      return res.status(500).json({
        ok: false,
        error: error.message || "Could not build git summary",
      });
    }
  }));

  app.get("/api/browse/sqlite-table", (req, res) => {
    const resolvedPath = resolvePathInRoot(req.query.path);
    if (!resolvedPath.ok) {
      return res.status(400).json({ ok: false, error: resolvedPath.error });
    }
    if (rejectAgentSecretRead(req, res, resolvedPath, req.query.path)) return;
    if (isTraceStateBrowsePath(resolvedPath.relativePath, { rootDir: kRootResolved, fsModule: fs })) {
      return rejectPolicyPath(req, res, {
        reason: "trace_state_protected",
        value: req.query.path,
        error: "Trace key and state paths are not readable from the explorer.",
      });
    }
    if (!isSqliteFilePath(resolvedPath.absolutePath)) {
      return res.status(400).json({ ok: false, error: "Path is not a sqlite file" });
    }
    const tableName =
      typeof req.query.table === "string"
        ? req.query.table
        : String(req.query.table ?? "");
    const limit = req.query.limit;
    const offset = req.query.offset;
    const sqliteResult = readSqliteTableData(
      resolvedPath.absolutePath,
      tableName,
      limit,
      offset,
    );
    if (!sqliteResult.ok) {
      return res.status(400).json({
        ok: false,
        error: sqliteResult.error || "Could not read sqlite table",
      });
    }
    return res.json({
      ok: true,
      path: resolvedPath.relativePath,
      table: sqliteResult.table,
      columns: sqliteResult.columns,
      rows: sqliteResult.rows,
      limit: sqliteResult.limit,
      offset: sqliteResult.offset,
      totalRows: sqliteResult.totalRows,
      ...(sqliteResult.totalRowsTruncated ? { totalRowsTruncated: true } : {}),
    });
  });

  app.get("/api/browse/git-diff", wrapAsync(async (req, res) => {
    const resolvedPath = resolvePathInRoot(req.query.path);
    if (!resolvedPath.ok) {
      return res.status(400).json({ ok: false, error: resolvedPath.error });
    }
    if (rejectAgentSecretRead(req, res, resolvedPath, req.query.path)) return;
    if (isTraceStateBrowsePath(resolvedPath.relativePath, { rootDir: kRootResolved, fsModule: fs })) {
      return rejectPolicyPath(req, res, {
        reason: "trace_state_protected",
        value: req.query.path,
        error: "Trace key and state paths are not readable from the explorer.",
      });
    }
    const relativePath = String(resolvedPath.relativePath || "").trim();
    if (!relativePath) {
      return res.status(400).json({ ok: false, error: "path is required" });
    }

    try {
      if (fs.existsSync(resolvedPath.absolutePath)) {
        const stats = fs.lstatSync(resolvedPath.absolutePath);
        if (stats.isDirectory()) {
          return res.status(400).json({ ok: false, error: "Path must be a file" });
        }
      }
      const statusResult = await runGitCommandWithExitCode(
        ["--literal-pathspecs", "status", "--porcelain", "--ignore-submodules=dirty", "--", relativePath],
        kRootResolved,
      );
      if (
        !statusResult.ok &&
        /not a git repository/i.test(statusResult.stderr || "")
      ) {
        return res.status(400).json({ ok: false, error: "No git repo at this root" });
      }
      const headExists = await runGitCommandWithExitCode(
        ["rev-parse", "--verify", "HEAD"],
        kRootResolved,
      );
      if (headExists.ok) {
        const treeMatch = await runGitCommandWithExitCode(
          ["--literal-pathspecs", "ls-tree", "-d", "-z", "HEAD", "--", relativePath],
          kRootResolved,
        );
        if (!treeMatch.ok) {
          return res.status(400).json({ ok: false, error: "Path must be a file" });
        }
        const treeEntries = treeMatch.stdout.split("\0").filter(Boolean);
        for (const entry of treeEntries) {
          const tabIdx = entry.indexOf("\t");
          const meta = tabIdx >= 0 ? entry.slice(0, tabIdx) : "";
          const entryPath = tabIdx >= 0 ? entry.slice(tabIdx + 1) : entry;
          if (/\btree\b/.test(meta) || entryPath !== relativePath) {
            return res.status(400).json({ ok: false, error: "Path must be a file" });
          }
        }
      }
      const statusLines = statusResult.stdout
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
      const rawStatus = statusLines[0]?.slice(0, 2) || "";
      const isUntracked = statusLines.some((line) => line.startsWith("??"));
      const statusKind =
        rawStatus === "??" || rawStatus.includes("A")
          ? "U"
          : rawStatus.includes("D")
            ? "D"
            : "M";

      const diffResult = isUntracked
        ? await runGitCommandWithExitCode(
            ["diff", "--no-index", "--", "/dev/null", resolvedPath.absolutePath],
            kRootResolved,
          )
        : await runGitCommandWithExitCode(
            ["--literal-pathspecs", "diff", "--ignore-submodules=dirty", "HEAD", "--", relativePath],
            kRootResolved,
          );

      const untrackedAllowedFailure =
        isUntracked && diffResult.exitCode === 1 && diffResult.stdout;
      if (!diffResult.ok && !untrackedAllowedFailure) {
        return res.status(500).json({
          ok: false,
          error: diffResult.stderr || diffResult.error || "Could not load file diff",
        });
      }

      const content = String(diffResult.stdout || "")
        .replaceAll(resolvedPath.absolutePath, relativePath)
        .trimEnd();
      return res.json({
        ok: true,
        path: relativePath,
        content,
        statusKind,
        isDeleted: statusKind === "D",
      });
    } catch (error) {
      return res.status(500).json({
        ok: false,
        error: error.message || "Could not load file diff",
      });
    }
  }));

  // Issue #140: the Sync button runs the shared git-sync engine (writer
  // lock, commits only changed paths, merge-tree integration, status file)
  // instead of its own `add -A` / commit / push in the live tree.
  app.post("/api/browse/git-sync", wrapAsync(async (req, res) => {
    if (!fs.existsSync(path.join(kRootResolved, ".git"))) {
      return res.status(400).json({ ok: false, error: "No git repo at this root" });
    }
    // The operator box lock (box-lock.js) is held here, around the CLI run:
    // a manual-trigger CLI never takes it itself.
    const { signal, cleanup } = createRequestAbortSignal(req, res);
    let result;
    try {
      if (signal.aborted) return;
      result = await getBoxLock().withBoxLock(
        {
          step: "git-sync",
          by: "api:git-sync",
          waitMs: requestBoxLockWaitMs(req),
          maxWaitMs: kBoxLockHttpMaxWaitMs,
          signal,
          rcOf: (synced) => (synced?.outcome === "ok" || synced?.outcome === "warning" || synced?.outcome === "disabled" ? 0 : 1),
        },
        () => runGitSync({
          message: String(req.body?.message || "").trim() || "sync changes",
          trigger: "manual",
        }),
      );
    } catch (error) {
      if (error?.code === "box_lock_aborted") return;
      if (signal.aborted) {
        console.warn(
          `[alphaclaw] git-sync failed after client disconnect: ${redactSecretText(error?.message || String(error))}`,
        );
        return;
      }
      if (sendIfBoxLocked(res, error)) return;
      throw error;
    } finally {
      cleanup();
    }
    if (signal.aborted || res.writableEnded || res.destroyed) return;
    const body = {
      outcome: result.outcome,
      code: result.code,
      committed: result.committed === true,
      pushed: result.pushed === true,
      shortHash: result.shortHash || "",
      paths: Array.isArray(result.paths) ? result.paths : [],
    };
    if (result.outcome === "ok" || result.outcome === "warning" || result.outcome === "disabled") {
      return res.json({ ok: true, ...body, message: result.message });
    }
    const status = result.code === "not_configured" ? 400 : result.outcome === "refused" || result.outcome === "held" ? 409 : 500;
    return res.status(status).json({
      ok: false,
      ...body,
      error: result.message || "Could not sync changes",
      ...(result.action ? { hint: result.action } : {}),
    });
  }));

  app.put("/api/browse/write", wrapAsync(async (req, res) => {
    const { path: targetPath, content } = req.body || {};
    const resolvedPath = resolvePathInRoot(targetPath);
    if (!resolvedPath.ok) {
      return res.status(400).json({ ok: false, error: resolvedPath.error });
    }
    if (rejectRootPath(req, res, resolvedPath, targetPath)) return;
    if (rejectAgentDeniedMutation(req, res, resolvedPath, targetPath)) return;
    const normalizedPolicyPath = normalizePolicyPath(resolvedPath.relativePath);
    const isTraceProtected = isTraceStateBrowsePath(resolvedPath.relativePath, {
      rootDir: kRootResolved,
      fsModule: fs,
    });
    if (
      matchesPolicyPath(kLockedBrowsePaths, normalizedPolicyPath) ||
      isTraceProtected
    ) {
      return rejectPolicyPath(req, res, {
        reason: isTraceProtected ? "trace_state_protected" : "locked_path",
        value: targetPath,
        error: "This file is managed by AlphaClaw and cannot be edited.",
      });
    }
    if (typeof content !== "string") {
      return res.status(400).json({ ok: false, error: "content must be a string" });
    }

    try {
      const stats = fs.statSync(resolvedPath.absolutePath);
      if (!stats.isFile()) {
        return res.status(400).json({ ok: false, error: "Path is not a file" });
      }
      // Atomic (temp + fsync + rename) so the gateway's config watcher and
      // other readers never observe a torn openclaw.json (F153); the file's
      // own mode is preserved on the fresh inode.
      writeFileAtomic(resolvedPath.absolutePath, content, {
        fsModule: fs,
        mode: stats.mode & 0o777,
      });
      const restartRequired = markRestartIfNeeded(resolvedPath.relativePath);
      return res.json({
        ok: true,
        path: resolvedPath.relativePath,
        ...(restartRequired ? { restartRequired: true } : {}),
      });
    } catch (error) {
      return res
        .status(500)
        .json({ ok: false, error: error.message || "Could not save file" });
    }
  }));

  app.post("/api/browse/create-file", (req, res) => {
    const targetPath = String(req.body?.path || "").trim();
    if (!targetPath) {
      return res.status(400).json({ ok: false, error: "path is required" });
    }
    const resolvedPath = resolvePathInRoot(targetPath);
    if (!resolvedPath.ok) {
      return res.status(400).json({ ok: false, error: resolvedPath.error });
    }
    if (rejectAgentDeniedMutation(req, res, resolvedPath, targetPath)) return;
    const normalizedPolicyPath = normalizePolicyPath(resolvedPath.relativePath);
    const isTraceProtected = isTraceStateBrowsePath(resolvedPath.relativePath, {
      rootDir: kRootResolved,
      fsModule: fs,
    });
    if (
      matchesPolicyPath(kLockedBrowsePaths, normalizedPolicyPath) ||
      isTraceProtected
    ) {
      return rejectPolicyPath(req, res, {
        reason: isTraceProtected ? "trace_state_protected" : "locked_path",
        value: targetPath,
        error: "Cannot create files in a locked path.",
      });
    }
    try {
      if (fs.existsSync(resolvedPath.absolutePath)) {
        return res
          .status(409)
          .json({ ok: false, error: "A file or folder already exists at this path" });
      }
      const parentDir = path.dirname(resolvedPath.absolutePath);
      fs.mkdirSync(parentDir, { recursive: true });
      fs.writeFileSync(resolvedPath.absolutePath, "", "utf8");
      const restartRequired = markRestartIfNeeded(resolvedPath.relativePath);
      return res.json({
        ok: true,
        path: resolvedPath.relativePath,
        ...(restartRequired ? { restartRequired: true } : {}),
      });
    } catch (error) {
      return res
        .status(500)
        .json({ ok: false, error: error.message || "Could not create file" });
    }
  });

  app.post("/api/browse/create-folder", (req, res) => {
    const targetPath = String(req.body?.path || "").trim();
    if (!targetPath) {
      return res.status(400).json({ ok: false, error: "path is required" });
    }
    const resolvedPath = resolvePathInRoot(targetPath);
    if (!resolvedPath.ok) {
      return res.status(400).json({ ok: false, error: resolvedPath.error });
    }
    if (rejectAgentDeniedMutation(req, res, resolvedPath, targetPath)) return;
    const normalizedPolicyPath = normalizePolicyPath(resolvedPath.relativePath);
    if (
      matchesPolicyPath(kLockedBrowsePaths, normalizedPolicyPath) ||
      isTraceStateBrowsePath(resolvedPath.relativePath, { rootDir: kRootResolved, fsModule: fs })
    ) {
      return res.status(403).json({
        ok: false,
        error: "Cannot create folders in a locked path.",
      });
    }
    try {
      if (fs.existsSync(resolvedPath.absolutePath)) {
        return res
          .status(409)
          .json({ ok: false, error: "A file or folder already exists at this path" });
      }
      fs.mkdirSync(resolvedPath.absolutePath, { recursive: true });
      return res.json({ ok: true, path: resolvedPath.relativePath });
    } catch (error) {
      return res
        .status(500)
        .json({ ok: false, error: error.message || "Could not create folder" });
    }
  });

  app.post("/api/browse/move", (req, res) => {
    const fromPath = String(req.body?.from || "").trim();
    const toPath = String(req.body?.to || "").trim();
    if (!fromPath || !toPath) {
      return res.status(400).json({ ok: false, error: "from and to are required" });
    }
    const resolvedFrom = resolvePathInRoot(fromPath);
    if (!resolvedFrom.ok) {
      return res.status(400).json({ ok: false, error: resolvedFrom.error });
    }
    const resolvedTo = resolvePathInRoot(toPath);
    if (!resolvedTo.ok) {
      return res.status(400).json({ ok: false, error: resolvedTo.error });
    }
    if (rejectRootPath(req, res, resolvedFrom, fromPath)) return;
    if (rejectRootPath(req, res, resolvedTo, toPath)) return;
    if (rejectAgentDeniedMutation(req, res, resolvedFrom, fromPath)) return;
    if (rejectAgentDeniedMutation(req, res, resolvedTo, toPath)) return;
    const normalizedToPolicy = normalizePolicyPath(resolvedTo.relativePath);
    // Source: at/under a policy path OR an ancestor carrying one (F148).
    const sourceCarries = targetCarriesPolicyPath(resolvedFrom);
    if (sourceCarries.contains) {
      return rejectPolicyPath(req, res, {
        reason: `source_${sourceCarries.reason}`,
        value: fromPath,
        error: "Source path is protected and cannot be moved.",
      });
    }
    // Destination: never into, onto, or over an ancestor of a locked or
    // protected path.
    if (containsPolicyPath(kLockedBrowsePaths, normalizedToPolicy)) {
      return rejectPolicyPath(req, res, {
        reason: "destination_locked",
        value: toPath,
        error: "Cannot move into a locked path.",
      });
    }
    if (
      containsPolicyPath(kProtectedBrowsePaths, normalizedToPolicy) ||
      isProtectedBrowseRootDir(normalizedToPolicy) ||
      isUsageLedgerBrowsePath(normalizedToPolicy) ||
      isTraceStateBrowsePath(resolvedTo.relativePath, { rootDir: kRootResolved, fsModule: fs }) ||
      isConfiguredTraceAncestorAbsolutePath(resolvedTo.absolutePath, { fsModule: fs })
    ) {
      return rejectPolicyPath(req, res, {
        reason: "destination_protected",
        value: toPath,
        error: "Cannot move onto a protected path.",
      });
    }
    try {
      if (!fs.existsSync(resolvedFrom.absolutePath)) {
        return res.status(404).json({ ok: false, error: "Source path does not exist" });
      }
      if (fs.existsSync(resolvedTo.absolutePath)) {
        return res.status(409).json({ ok: false, error: "A file or folder already exists at the destination" });
      }
      const parentDir = path.dirname(resolvedTo.absolutePath);
      fs.mkdirSync(parentDir, { recursive: true });
      fs.renameSync(resolvedFrom.absolutePath, resolvedTo.absolutePath);
      const restartRequired = markRestartIfNeeded(
        resolvedFrom.relativePath,
        resolvedTo.relativePath,
      );
      return res.json({
        ok: true,
        from: resolvedFrom.relativePath,
        to: resolvedTo.relativePath,
        ...(restartRequired ? { restartRequired: true } : {}),
      });
    } catch (error) {
      return res.status(500).json({ ok: false, error: error.message || "Could not move path" });
    }
  });

  app.delete("/api/browse/delete", (req, res) => {
    const targetPath = String(req.body?.path || "").trim();
    const resolvedPath = resolvePathInRoot(targetPath);
    if (!resolvedPath.ok) {
      return res.status(400).json({ ok: false, error: resolvedPath.error });
    }
    if (rejectRootPath(req, res, resolvedPath, req.body?.path)) return;
    if (rejectAgentDeniedMutation(req, res, resolvedPath, targetPath)) return;
    const carries = targetCarriesPolicyPath(resolvedPath);
    if (carries.contains) {
      return rejectPolicyPath(req, res, {
        reason: carries.reason,
        value: targetPath,
        error: "This path cannot be deleted from the explorer.",
      });
    }
    try {
      if (!fs.existsSync(resolvedPath.absolutePath)) {
        return res.status(404).json({ ok: false, error: "Path does not exist" });
      }
      const stats = fs.statSync(resolvedPath.absolutePath);
      const isDirectory = stats.isDirectory();
      if (!stats.isFile() && !isDirectory) {
        return res.status(400).json({ ok: false, error: "Path is not a file or folder" });
      }
      fs.rmSync(resolvedPath.absolutePath, { recursive: isDirectory, force: true });
      const restartRequired = markRestartIfNeeded(resolvedPath.relativePath);
      return res.json({
        ok: true,
        path: resolvedPath.relativePath,
        type: isDirectory ? "folder" : "file",
        ...(restartRequired ? { restartRequired: true } : {}),
      });
    } catch (error) {
      return res.status(500).json({
        ok: false,
        error: error.message || "Could not delete path",
      });
    }
  });

  app.post("/api/browse/restore", wrapAsync(async (req, res) => {
    const { path: targetPath } = req.body || {};
    const resolvedPath = resolvePathInRoot(targetPath);
    if (!resolvedPath.ok) {
      return res.status(400).json({ ok: false, error: resolvedPath.error });
    }
    const relativePath = String(resolvedPath.relativePath || "").trim();
    if (!relativePath) {
      return res.status(400).json({ ok: false, error: "path is required" });
    }
    if (rejectAgentDeniedMutation(req, res, resolvedPath, targetPath)) return;
    const carries = targetCarriesPolicyPath(resolvedPath);
    if (carries.contains) {
      return rejectPolicyPath(req, res, {
        reason: carries.reason,
        value: targetPath,
        error: "This path is protected and cannot be restored from git.",
      });
    }
    if (fs.existsSync(resolvedPath.absolutePath)) {
      const stats = fs.lstatSync(resolvedPath.absolutePath);
      if (stats.isDirectory()) {
        return res
          .status(400)
          .json({ ok: false, error: "Only single files can be restored from git" });
      }
    }
    const headExists = await runGitCommandWithExitCode(
      ["rev-parse", "--verify", "HEAD"],
      kRootResolved,
    );
    if (headExists.ok) {
      const headTree = await runGitCommandWithExitCode(
        ["--literal-pathspecs", "ls-tree", "-d", "-z", "HEAD", "--", relativePath],
        kRootResolved,
      );
      if (!headTree.ok) {
        return res
          .status(400)
          .json({ ok: false, error: "Only single files can be restored from git" });
      }
      const treeEntries = headTree.stdout.split("\0").filter(Boolean);
      for (const entry of treeEntries) {
        const tabIdx = entry.indexOf("\t");
        const meta = tabIdx >= 0 ? entry.slice(0, tabIdx) : "";
        const entryPath = tabIdx >= 0 ? entry.slice(tabIdx + 1) : entry;
        if (/\btree\b/.test(meta) || entryPath !== relativePath) {
          return res
            .status(400)
            .json({ ok: false, error: "Only single files can be restored from git" });
        }
      }
    }
    const indexFileMatches = await runGitCommandWithExitCode(
      ["--literal-pathspecs", "ls-files", "-z", "--", relativePath],
      kRootResolved,
    );
    if (!indexFileMatches.ok) {
      return res
        .status(400)
        .json({ ok: false, error: "Only single files can be restored from git" });
    }
    const indexEntries = indexFileMatches.stdout.split("\0").filter(Boolean);
    if (indexEntries.some((entry) => entry !== relativePath)) {
      return res
        .status(400)
        .json({ ok: false, error: "Only single files can be restored from git" });
    }
    const restoreResult = await runGitCommand(
      ["--literal-pathspecs", "restore", "--staged", "--worktree", "--", relativePath],
      kRootResolved,
    );
    const fallbackResult = !restoreResult.ok
      ? await runGitCommand(
          ["--literal-pathspecs", "checkout", "--", relativePath],
          kRootResolved,
        )
      : { ok: true };
    if (!restoreResult.ok && !fallbackResult.ok) {
      return res.status(500).json({
        ok: false,
        error:
          restoreResult.error ||
          fallbackResult.error ||
          "Could not restore file from git",
      });
    }
    const restartRequired = markRestartIfNeeded(relativePath);
    return res.json({
      ok: true,
      path: relativePath,
      restored: fs.existsSync(resolvedPath.absolutePath),
      ...(restartRequired ? { restartRequired: true } : {}),
    });
  }));
};

module.exports = { registerBrowseRoutes };
