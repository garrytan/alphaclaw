const kDefaultBusyTimeoutMs = 5000;

const openReadOnlySqlite = (
  filePath,
  { busyTimeoutMs = kDefaultBusyTimeoutMs } = {},
) => {
  const timeoutMs =
    Number.isInteger(busyTimeoutMs) && busyTimeoutMs >= 0
      ? busyTimeoutMs
      : kDefaultBusyTimeoutMs;
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(filePath, { readOnly: true, timeout: timeoutMs });
  try {
    db.exec(`PRAGMA busy_timeout = ${timeoutMs};`);
  } catch (error) {
    try {
      db.close();
    } catch {}
    throw error;
  }
  return db;
};

module.exports = { kDefaultBusyTimeoutMs, openReadOnlySqlite };
