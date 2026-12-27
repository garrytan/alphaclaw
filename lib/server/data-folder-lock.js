/**
 * Keeps a data folder to one AlphaClaw on one host, so two never manage the same gateway or
 * write the same files.
 *
 * The owner holds an exclusive SQLite transaction on alphaclaw.lock for as long as it lives. SQLite
 * backs that with an operating system file lock, which is freed on any exit, a kill included, so
 * there is no stale lock to clean up. It does not reach across network shares or between containers.
 *
 * On macOS and Linux, a process that opens and closes this file a second time drops its own lock
 * (POSIX fcntl). Nothing else in AlphaClaw may open, read or copy it.
 */
const fs = require("fs");
const path = require("path");

const kLockFile = "alphaclaw.lock";
const kSqliteBusy = 5;
// An update starts the new process just before the old one exits.
const kWaitMs = 5000;

// Also keeps each database from being garbage collected, which would free its lock.
const heldLocks = new Map();

const lockDataFolder = (rootDir, timeoutMs) => {
  fs.mkdirSync(rootDir, { recursive: true });
  const folder = fs.realpathSync(rootDir);
  if (heldLocks.has(folder)) return;
  // Loaded here: the short commands also run on Node versions that warn about it.
  const { DatabaseSync } = require("node:sqlite");
  const file = path.join(folder, kLockFile);
  // Private from the start: another user who can read the file could lock it too.
  fs.closeSync(fs.openSync(file, "a", 0o600));
  const database = new DatabaseSync(file, { timeout: timeoutMs });
  try {
    database.exec("BEGIN EXCLUSIVE");
  } catch (err) {
    database.close();
    throw err;
  }
  heldLocks.set(folder, database);
};

/** Take the folder for the life of this process, or print why not and exit. Asking again is free. */
const lockDataFolderOrExit = (rootDir, { timeoutMs = kWaitMs } = {}) => {
  try {
    lockDataFolder(rootDir, timeoutMs);
  } catch (err) {
    // The low byte is the primary result code.
    console.error(
      (err.errcode & 0xff) === kSqliteBusy
        ? `[alphaclaw] Another AlphaClaw already uses ${rootDir}. Stop it first, or choose another --root-dir.`
        : `[alphaclaw] Cannot lock the data folder ${rootDir}: ${err.message}. Not starting, as another AlphaClaw could be using it.`,
    );
    process.exit(1);
  }
};

module.exports = { lockDataFolderOrExit };
