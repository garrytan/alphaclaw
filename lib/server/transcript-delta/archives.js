"use strict";

const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const { kMaxArchiveLineBytes } = require("./constants");

// Matches OpenClaw 2026.12.4 transcript-file-names.ts archive naming:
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

const discoverArchiveFiles = ({ sessionsDir, fsModule = fs }) => {
  if (!sessionsDir || !fsModule.existsSync(sessionsDir)) return [];
  let realSessionsDir;
  try {
    realSessionsDir = fsModule.realpathSync(sessionsDir);
  } catch {
    return [];
  }
  let entries;
  try {
    entries = fsModule.readdirSync(realSessionsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files = [];
  for (const entry of entries) {
    const parsed = parseArchiveFileName(entry.name);
    if (!parsed) continue;
    const candidatePath = path.join(realSessionsDir, entry.name);
    let realFilePath;
    let stat;
    try {
      realFilePath = fsModule.realpathSync(candidatePath);
      const rel = path.relative(realSessionsDir, realFilePath);
      if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue;
      stat = fsModule.statSync(realFilePath);
      if (!stat.isFile()) continue;
    } catch {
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
  return files;
};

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

  let pendingChunks = [];
  let pendingBytes = 0;
  let lineNumber = 0;

  const flushLine = (buf) => {
    lineNumber += 1;
    let end = buf.length;
    if (end > 0 && buf[end - 1] === 0x0d) end -= 1;
    return {
      lineNumber,
      lineBytes: end,
      text: buf.subarray(0, end).toString("utf8"),
    };
  };

  try {
    for await (const rawChunk of decompressor) {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      let start = 0;
      while (start < chunk.length) {
        const nlIdx = chunk.indexOf(0x0a, start);
        if (nlIdx === -1) {
          const tail = chunk.subarray(start);
          pendingBytes += tail.length;
          if (pendingBytes > maxLineBytes) {
            const err = new Error(
              "Archive JSONL line exceeded maximum size (" + maxLineBytes + " bytes).",
            );
            err.code = "archive_decode_error";
            throw err;
          }
          pendingChunks.push(Buffer.from(tail));
          break;
        }
        const segment = chunk.subarray(start, nlIdx);
        const totalLineBytes = pendingBytes + segment.length;
        if (totalLineBytes > maxLineBytes) {
          const err = new Error(
            "Archive JSONL line exceeded maximum size (" + maxLineBytes + " bytes).",
          );
          err.code = "archive_decode_error";
          throw err;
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

    if (pendingBytes > 0) {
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
  compareFileToWatermark,
  streamZstdLines,
};
