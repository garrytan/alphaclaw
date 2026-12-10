"use strict";

const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const { kMaxArchiveLineBytes } = require("./constants");

// Matches OpenClaw 2026.12.7 transcript-file-names.ts archive naming:
// <sessionId>.jsonl.(reset|deleted).<YYYY-MM-DDTHH-MM-SS(.mmm)?Z>(.<32hex>)?.zst
const kArchiveFileNamePattern =
  /^(.+)\.jsonl\.(reset|deleted)\.(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(?:\.\d{3})?Z)(?:\.([0-9a-f]{32}))?\.zst$/;

const parseArchiveFileName = (fileName) => {
  const match = kArchiveFileNamePattern.exec(String(fileName || ""));
  if (!match) return null;
  const sessionId = match[1];
  // Exclude compaction checkpoints or trajectory files if any matched.
  if (!sessionId || sessionId.endsWith(".trajectory") || sessionId.includes(".checkpoint.")) {
    return null;
  }
  return {
    fileName,
    sessionId,
    reason: match[2],
    archiveTimestamp: match[3],
    uniqueSuffix: match[4] || null,
  };
};

const discoverArchiveFilesWithDiagnostics = ({ sessionsDir, fsModule = fs }) => {
  if (!sessionsDir) return { files: [], errors: [], dirUnreadable: false };
  let realSessionsDir;
  try {
    realSessionsDir = fsModule.realpathSync(sessionsDir);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return { files: [], errors: [], dirUnreadable: false };
    }
    return {
      files: [],
      errors: [
        {
          code: "archive_read_failed",
          message: "Sessions directory is unreadable: " + (err?.code || err?.message || "access error"),
        },
      ],
      dirUnreadable: true,
    };
  }
  let entries;
  try {
    entries = fsModule.readdirSync(realSessionsDir, { withFileTypes: true });
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return { files: [], errors: [], dirUnreadable: false };
    }
    return {
      files: [],
      errors: [
        {
          code: "archive_read_failed",
          message: "Failed reading sessions directory: " + (err?.code || err?.message || "readdir error"),
        },
      ],
      dirUnreadable: true,
    };
  }
  const files = [];
  const errors = [];
  for (const entry of entries) {
    const parsed = parseArchiveFileName(entry.name);
    if (!parsed) continue;
    const candidatePath = path.join(realSessionsDir, entry.name);
    let realFilePath;
    let stat;
    try {
      realFilePath = fsModule.realpathSync(candidatePath);
      const rel = path.relative(realSessionsDir, realFilePath);
      if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
        errors.push({
          code: "archive_decode_error",
          sessionId: parsed.sessionId,
          message: "Archive file " + entry.name + " escaped sessions directory via symlink.",
        });
        continue;
      }
      stat = fsModule.statSync(realFilePath);
      if (!stat.isFile()) {
        errors.push({
          code: "archive_decode_error",
          sessionId: parsed.sessionId,
          message: "Archive path " + entry.name + " is not a regular file.",
        });
        continue;
      }
    } catch (err) {
      if (!err || err.code !== "ENOENT") {
        errors.push({
          code: "archive_read_failed",
          sessionId: parsed.sessionId,
          message: "Failed accessing archive " + entry.name + ": " + (err?.code || err?.message || "stat error"),
        });
      }
      continue;
    }
    files.push({
      ...parsed,
      filePath: realFilePath,
      mtimeMs: Math.floor(stat.mtimeMs),
      sizeBytes: stat.size,
    });
  }
  files.sort((a, b) => a.mtimeMs - b.mtimeMs || (a.fileName < b.fileName ? -1 : a.fileName > b.fileName ? 1 : 0));
  return { files, errors, dirUnreadable: false };
};

const discoverArchiveFiles = (opts) => discoverArchiveFilesWithDiagnostics(opts).files;

const compareFileToWatermark = (file, watermark) => {
  if (!watermark || !watermark.last_archive_file) return 1;
  if (file.mtimeMs < watermark.last_archive_mtime_ms) return -1;
  if (file.mtimeMs > watermark.last_archive_mtime_ms) return 1;
  if (file.fileName < watermark.last_archive_file) return -1;
  if (file.fileName > watermark.last_archive_file) return 1;
  return 0;
};

// Streaming zstd line reader: NEVER slurps a huge .zst file into one Buffer.
// Enforces maxLineBytes on raw UTF-8 line buffers BEFORE decoding/JSON.parse.
async function* streamZstdLines(
  filePath,
  { fsModule = fs, maxLineBytes = kMaxArchiveLineBytes } = {},
) {
  const inputStream = fsModule.createReadStream(filePath);
  const decompressor = zlib.createZstdDecompress();
  inputStream.on("error", (err) => {
    decompressor.destroy(err);
  });
  inputStream.pipe(decompressor);

  const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
  let pendingChunks = [];
  let pendingBytes = 0;
  let droppingOversizedLine = false;
  let droppedLineBytes = 0;
  let lineNumber = 0;

  const flushLine = (buf) => {
    lineNumber += 1;
    let end = buf.length;
    if (end > 0 && buf[end - 1] === 0x0d) end -= 1;
    try {
      const text = utf8Decoder.decode(buf.subarray(0, end));
      return {
        lineNumber,
        lineBytes: end,
        text,
        decodeError: null,
      };
    } catch {
      return {
        lineNumber,
        lineBytes: end,
        text: null,
        decodeError: "Invalid UTF-8 byte sequence in archive JSONL line.",
      };
    }
  };

  try {
    for await (const rawChunk of decompressor) {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      let start = 0;
      while (start < chunk.length) {
        const nlIdx = chunk.indexOf(0x0a, start);
        if (droppingOversizedLine) {
          if (nlIdx === -1) {
            droppedLineBytes += chunk.length - start;
            break;
          }
          droppedLineBytes += nlIdx - start;
          lineNumber += 1;
          const bytes = droppedLineBytes;
          droppingOversizedLine = false;
          droppedLineBytes = 0;
          yield {
            lineNumber,
            lineBytes: bytes,
            text: null,
            decodeError: "Archive JSONL line exceeded maximum size (" + maxLineBytes + " bytes).",
          };
          start = nlIdx + 1;
          continue;
        }
        if (nlIdx === -1) {
          const tail = chunk.subarray(start);
          pendingBytes += tail.length;
          if (pendingBytes > maxLineBytes) {
            droppingOversizedLine = true;
            droppedLineBytes = pendingBytes;
            pendingChunks = [];
            pendingBytes = 0;
            break;
          }
          pendingChunks.push(Buffer.from(tail));
          break;
        }
        const segment = chunk.subarray(start, nlIdx);
        const totalLineBytes = pendingBytes + segment.length;
        if (totalLineBytes > maxLineBytes) {
          pendingChunks = [];
          pendingBytes = 0;
          lineNumber += 1;
          yield {
            lineNumber,
            lineBytes: totalLineBytes,
            text: null,
            decodeError: "Archive JSONL line exceeded maximum size (" + maxLineBytes + " bytes).",
          };
          start = nlIdx + 1;
          continue;
        }
        const lineBuf =
          pendingChunks.length === 0
            ? segment
            : Buffer.concat([...pendingChunks, segment], totalLineBytes);
        pendingChunks = [];
        pendingBytes = 0;
        yield flushLine(lineBuf);
        start = nlIdx + 1;
      }
    }

    if (droppingOversizedLine) {
      lineNumber += 1;
      yield {
        lineNumber,
        lineBytes: droppedLineBytes,
        text: null,
        decodeError: "Archive JSONL line exceeded maximum size (" + maxLineBytes + " bytes).",
      };
    } else if (pendingBytes > 0) {
      const lineBuf = Buffer.concat(pendingChunks, pendingBytes);
      pendingChunks = [];
      pendingBytes = 0;
      yield flushLine(lineBuf);
    }
  } finally {
    inputStream.destroy();
    decompressor.destroy();
  }
}

module.exports = {
  kArchiveFileNamePattern,
  parseArchiveFileName,
  discoverArchiveFiles,
  discoverArchiveFilesWithDiagnostics,
  compareFileToWatermark,
  streamZstdLines,
};
