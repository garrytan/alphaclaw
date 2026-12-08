const fs = require("node:fs");
const path = require("node:path");
const {
  kAllowedTables,
  kAllowedTableColumns,
  kExpectedOpenclawAgentSchemaVersion,
} = require("../../../lib/server/transcript-delta/constants");
const { assertAllowedSql } = require("../../../lib/server/transcript-delta/sqlite-reader");

const repoRoot = path.resolve(__dirname, "../../..");
const catalogPath = path.join(
  repoRoot,
  "node_modules",
  "openclaw",
  "dist",
  "assets",
  "sqlite-schema",
  "sqlite-agent-catalogs.json",
);
const openclawPkgPath = path.join(repoRoot, "node_modules", "openclaw", "package.json");

describe("guard: transcript-delta SQLite schema contract against pinned OpenClaw", () => {
  it("keeps the allowlist strictly scoped to 7 transcript/trajectory tables (zero auth tables)", () => {
    expect(kAllowedTables).toHaveLength(7);
    expect(kAllowedTables).toEqual([
      "session_nodes",
      "session_windows",
      "transcript_events",
      "transcript_event_identities",
      "transcript_rewrite_watermarks",
      "trajectory_runtime_events",
      "session_transcript_cold_archives",
    ]);
    expect(kAllowedTables).not.toContain("auth_profile_store");
    expect(kAllowedTables).not.toContain("auth_profile_state");
    expect(kAllowedTables).not.toContain("schema_meta");
  });

  it("verifies every allowlisted table and queried column exists in OpenClaw sqlite-agent-catalogs.json", () => {
    expect(fs.existsSync(catalogPath)).toBe(true);
    const catalog = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
    const openclawPkg = JSON.parse(fs.readFileSync(openclawPkgPath, "utf8"));
    const declaredAgentSchema = openclawPkg?.openclaw?.schemaVersions?.agent;
    expect(declaredAgentSchema).toBeGreaterThanOrEqual(kExpectedOpenclawAgentSchemaVersion);

    // Entry 0 of catalogs is OpenClaw's active agent schema catalog; verify it
    // directly so stale historical table shapes cannot mask a dropped column.
    const catalogEntries = Object.entries(catalog.catalogs || {});
    expect(catalogEntries.length).toBeGreaterThan(0);
    const [, activeCatalog] = catalogEntries[0];
    const tableColumns = new Map();
    for (const tableIdx of activeCatalog.tables || []) {
      const tableDef = catalog.tables[tableIdx];
      if (!tableDef) continue;
      tableColumns.set(
        tableDef.name,
        new Set((tableDef.columns || []).map((col) => col.name)),
      );
    }

    for (const [tableName, requiredCols] of Object.entries(kAllowedTableColumns)) {
      const actualCols = tableColumns.get(tableName);
      expect(actualCols, `Missing table ${tableName} in active OpenClaw agent catalog`).toBeDefined();
      for (const col of requiredCols) {
        expect(
          actualCols.has(col),
          `Missing column ${tableName}.${col} in active OpenClaw agent catalog`,
        ).toBe(true);
      }
    }
  });

  it("never references state/openclaw.sqlite or auth_profile_* in transcript-delta runtime modules", () => {
    const modDir = path.join(repoRoot, "lib", "server", "transcript-delta");
    const files = fs.readdirSync(modDir).filter((f) => f.endsWith(".js"));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const src = fs.readFileSync(path.join(modDir, file), "utf8");
      expect(src, `${file} must never touch state/openclaw.sqlite`).not.toMatch(
        /state\/openclaw\.sqlite|openclaw\.sqlite['"`]/,
      );
      expect(src, `${file} must never reference auth_profile_store or auth_profile_state`).not.toMatch(
        /auth_profile_store|auth_profile_state/,
      );
    }
  });

  it("enforces assertAllowedSql against non-allowlisted tables, writes, and multi-statements", () => {
    expect(() =>
      assertAllowedSql("SELECT session_id FROM session_windows WHERE session_id = ?"),
    ).not.toThrow();
    expect(() => assertAllowedSql("SELECT * FROM auth_profile_store")).toThrow(/allowlist/i);
    expect(() => assertAllowedSql("SELECT * FROM auth_profile_state")).toThrow(/allowlist/i);
    expect(() => assertAllowedSql("SELECT * FROM sqlite_master")).toThrow(/allowlist/i);
    expect(() => assertAllowedSql("DELETE FROM session_windows")).toThrow(/SELECT/i);
    expect(() =>
      assertAllowedSql("SELECT session_id FROM session_windows; DROP TABLE session_windows"),
    ).toThrow(/Multi-statement/i);
    expect(() =>
      assertAllowedSql("SELECT session_id FROM session_windows -- comment"),
    ).toThrow(/Forbidden/i);
  });
});
