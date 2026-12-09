// Streaming tar@8 archive validator and extractor for openclaw-package-override.js.
// tar@8's sync APIs (listSync/extractSync) materialize the entire uncompressed
// tarball in RAM via gunzipSync (~1 GiB RSS on a real OpenClaw archive); the
// async APIs stream-decompress via 64 KiB codec chunks and release memory when
// this short-lived child exits.
const fs = require("fs");
const path = require("path");
const tar = require("tar");

const kMaxReadSize = 64 * 1024;
const kExtractJobs = 4;
const kCoreManifestPattern = /^package\/node_modules\/(@[^/]+\/)?[^/]+\/package\.json$/;

const isSafeEntryType = (type) => type === "File" || type === "Directory" || type === "OldFile";

const emit = (payload) => {
  process.stdout.write(JSON.stringify(payload));
};

const run = async () => {
  const input = JSON.parse(fs.readFileSync(0, "utf8"));
  const { archivePath, cwd, cwdMode = 0o755, filterMode = "all" } = input || {};
  if (!archivePath || !cwd) {
    emit({ ok: false, reason: "unpack_failed", detail: "archivePath and cwd are required" });
    return;
  }

  const problems = [];
  await tar.list({
    file: archivePath,
    strict: true,
    maxReadSize: kMaxReadSize,
    onEntry: (entry) => {
      const name = String(entry.path || "");
      const parts = name.split("/");
      const typeOk = isSafeEntryType(entry.type);
      const nameOk = parts[0] === "package" && !name.startsWith("/") && !parts.includes("..") && !name.includes("\\");
      const modeOk = !((entry.mode || 0) & 0o6000);
      if (!typeOk || !nameOk || !modeOk) problems.push(`${entry.type} ${name.slice(0, 120)}`);
    },
  });
  if (problems.length) {
    emit({ ok: false, reason: "unsafe_archive", detail: problems.slice(0, 3).join("; ") });
    return;
  }

  fs.mkdirSync(cwd, { recursive: true, mode: cwdMode });

  let shipped = null;
  let filter;
  if (filterMode === "core-manifests") {
    filter = (entryPath, entry) =>
      isSafeEntryType(entry.type) &&
      (entryPath === "package/package.json" || kCoreManifestPattern.test(entryPath));
  } else if (filterMode === "plugin-manifest") {
    shipped = [];
    filter = (entryPath, entry) => {
      if (!isSafeEntryType(entry.type)) return false;
      if (entry.type === "File" || entry.type === "OldFile") {
        shipped.push(path.posix.normalize(entryPath).replace(/^package\//, ""));
      }
      return entryPath === "package/package.json";
    };
  } else {
    filter = (_entryPath, entry) => isSafeEntryType(entry.type);
  }

  await tar.extract({
    file: archivePath,
    cwd,
    strict: true,
    strip: 1,
    preserveOwner: false,
    maxReadSize: kMaxReadSize,
    jobs: kExtractJobs,
    filter,
  });

  emit(shipped ? { ok: true, shipped } : { ok: true });
};

run().catch((error) => {
  emit({ ok: false, reason: "unpack_failed", detail: String(error?.message || error).slice(0, 200) });
});
