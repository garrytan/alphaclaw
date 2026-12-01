const { kSqliteTablePageSize } = require("./constants");

const kBrowseSqliteBusyTimeoutMs = 2000;
const kMaxSqliteCellChars = 4096;
const kMaxSqliteByteTruncateChars = 1024;
const kMaxSqliteCountRows = 10_000;

const quoteSqliteIdentifier = (value) =>
  `"${String(value ?? "").replaceAll('"', '""')}"`;

const openBrowseSqliteReadOnly = (targetPath) => {
  let DatabaseSync = null;
  try {
    ({ DatabaseSync } = require("node:sqlite"));
  } catch {
    throw new Error("SQLite preview is unavailable on this Node runtime");
  }
  const database = new DatabaseSync(targetPath, {
    readOnly: true,
    timeout: kBrowseSqliteBusyTimeoutMs,
  });
  try {
    database.exec(`PRAGMA busy_timeout = ${kBrowseSqliteBusyTimeoutMs};`);
  } catch (error) {
    try {
      database.close();
    } catch {}
    throw error;
  }
  return database;
};

const buildPreviewSelectClause = (columns) => {
  if (!Array.isArray(columns) || columns.length === 0) return "*";
  return columns
    .map((column) => {
      const quoted = quoteSqliteIdentifier(column.name);
      return (
        `CASE ` +
        `WHEN typeof(${quoted}) = 'blob' THEN '[BLOB ' || length(${quoted}) || ' bytes]' ` +
        `WHEN typeof(${quoted}) = 'text' AND length(${quoted}) > ${kMaxSqliteCellChars} ` +
        `THEN substr(${quoted}, 1, ${kMaxSqliteCellChars}) || '… [truncated, ' || length(${quoted}) || ' chars]' ` +
        `WHEN typeof(${quoted}) = 'text' AND length(CAST(${quoted} AS BLOB)) > ${kMaxSqliteCellChars} ` +
        `THEN substr(${quoted}, 1, ${kMaxSqliteByteTruncateChars}) || '… [truncated, ' || length(CAST(${quoted} AS BLOB)) || ' bytes]' ` +
        `ELSE ${quoted} END AS ${quoted}`
      );
    })
    .join(", ");
};

const readSqliteSummary = (targetPath) => {
  const database = openBrowseSqliteReadOnly(targetPath);
  try {
    const allObjects = database
      .prepare(
        `
          SELECT name, type
          FROM sqlite_master
          WHERE type IN ('table', 'view')
            AND name NOT LIKE 'sqlite_%'
          ORDER BY type, name
        `,
      )
      .all();
    const maxObjects = 12;
    const objects = allObjects.slice(0, maxObjects).map((entry) => {
      const objectName = typeof entry?.name === "string" ? entry.name : "";
      const objectType = String(entry?.type || "table").trim() || "table";
      if (!objectName) return null;
      const quotedName = quoteSqliteIdentifier(objectName);
      const columns = database
        .prepare(`PRAGMA table_info(${quotedName})`)
        .all()
        .filter((column) => typeof column?.name === "string" && column.name.length > 0)
        .map((column) => ({
          name: column.name,
          type: String(column?.type || "").trim(),
          notNull: Number(column?.notnull || 0) === 1,
          isPrimaryKey: Number(column?.pk || 0) > 0,
        }));
      let sampleRows = [];
      if (objectType === "table") {
        try {
          const selectClause = buildPreviewSelectClause(columns);
          sampleRows = database
            .prepare(`SELECT ${selectClause} FROM ${quotedName} LIMIT 5`)
            .all();
        } catch {
          sampleRows = [];
        }
      }
      return {
        name: objectName,
        type: objectType,
        columns,
        sampleRows,
      };
    });
    return {
      totalObjects: allObjects.length,
      truncated: allObjects.length > maxObjects,
      objects: objects.filter(Boolean),
    };
  } finally {
    database.close();
  }
};

const clampSqlitePageValue = (value, fallbackValue, maxValue) => {
  const parsedValue = Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(parsedValue)) return fallbackValue;
  return Math.max(0, Math.min(maxValue, parsedValue));
};

const readSqliteTableData = (targetPath, tableName, limit, offset) => {
  const rawTableName = typeof tableName === "string" ? tableName : String(tableName ?? "");
  const trimmedTableName = rawTableName.trim();
  if (!trimmedTableName) {
    return { ok: false, error: "table is required" };
  }
  let database;
  try {
    database = openBrowseSqliteReadOnly(targetPath);
  } catch (error) {
    return {
      ok: false,
      error: error.message || "SQLite preview is unavailable on this Node runtime",
    };
  }
  try {
    const lookupStmt = database.prepare(
      `
        SELECT name
        FROM sqlite_master
        WHERE type IN ('table', 'view')
          AND name = ?
        LIMIT 1
      `,
    );
    const matchedTable =
      lookupStmt.get(rawTableName) ||
      (trimmedTableName !== rawTableName ? lookupStmt.get(trimmedTableName) : null);
    if (!matchedTable) {
      return { ok: false, error: "table not found" };
    }
    const safeTableName = matchedTable.name;
    const quotedTableName = quoteSqliteIdentifier(safeTableName);
    const columns = database
      .prepare(`PRAGMA table_info(${quotedTableName})`)
      .all()
      .filter((column) => typeof column?.name === "string" && column.name.length > 0)
      .map((column) => ({
        name: column.name,
        type: String(column?.type || "").trim(),
        notNull: Number(column?.notnull || 0) === 1,
        isPrimaryKey: Number(column?.pk || 0) > 0,
      }));
    const countProbeLimit = kMaxSqliteCountRows + 1;
    const totalRowsResult = database
      .prepare(
        `SELECT COUNT(*) AS count FROM (SELECT 1 FROM ${quotedTableName} LIMIT ?)`,
      )
      .get(countProbeLimit);
    const countedRows = Number(totalRowsResult?.count || 0);
    const totalRowsTruncated = countedRows > kMaxSqliteCountRows;
    const safeLimit =
      clampSqlitePageValue(limit, kSqliteTablePageSize, 200) || kSqliteTablePageSize;
    const safeOffset = clampSqlitePageValue(offset, 0, Number.MAX_SAFE_INTEGER);
    const selectClause = buildPreviewSelectClause(columns);
    const rawRows = database
      .prepare(`SELECT ${selectClause} FROM ${quotedTableName} LIMIT ? OFFSET ?`)
      .all(safeLimit + 1, safeOffset);
    const hasMore = rawRows.length > safeLimit;
    const rows = hasMore ? rawRows.slice(0, safeLimit) : rawRows;
    const totalRows = totalRowsTruncated
      ? Math.max(kMaxSqliteCountRows, safeOffset + rows.length + (hasMore ? 1 : 0))
      : countedRows;
    return {
      ok: true,
      table: safeTableName,
      columns,
      rows,
      limit: safeLimit,
      offset: safeOffset,
      totalRows,
      ...(totalRowsTruncated ? { totalRowsTruncated: true } : {}),
    };
  } catch (error) {
    return { ok: false, error: error.message || "Could not read sqlite table" };
  } finally {
    database.close();
  }
};

module.exports = {
  kBrowseSqliteBusyTimeoutMs,
  kMaxSqliteCellChars,
  kMaxSqliteCountRows,
  quoteSqliteIdentifier,
  readSqliteSummary,
  clampSqlitePageValue,
  readSqliteTableData,
};
