const { readFileSync } = require("node:fs");
const path = require("node:path");
const { kObservedSchemas } = require("../../live/database-fixture");

const kRepoRoot = path.join(__dirname, "..", "..", "..");
const kExactVersionPattern = /^\d{4}\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

describe("guard: OpenClaw pin stays synced across package.json, fixtures, and README", () => {
  it("pins an exact OpenClaw version covered by kObservedSchemas and matching node_modules", () => {
    const pkg = JSON.parse(readFileSync(path.join(kRepoRoot, "package.json"), "utf8"));
    const pin = pkg.dependencies?.openclaw;
    expect(typeof pin).toBe("string");
    expect(pin).toMatch(kExactVersionPattern);

    const observed = kObservedSchemas[pin];
    expect(
      observed,
      `tests/live/database-fixture.js kObservedSchemas is missing an entry for pinned openclaw@${pin}`,
    ).toBeDefined();
    expect(Number.isInteger(observed.state)).toBe(true);
    expect(Number.isInteger(observed.agent)).toBe(true);

    const installedPkg = JSON.parse(
      readFileSync(path.join(kRepoRoot, "node_modules", "openclaw", "package.json"), "utf8"),
    );
    expect(installedPkg.version).toBe(pin);
    expect(installedPkg.openclaw?.schemaVersions).toEqual({
      state: observed.state,
      agent: observed.agent,
    });
  });

  it("documents the pinned OpenClaw version as the current pin in README.md", () => {
    const pkg = JSON.parse(readFileSync(path.join(kRepoRoot, "package.json"), "utf8"));
    const pin = pkg.dependencies?.openclaw;
    const readme = readFileSync(path.join(kRepoRoot, "README.md"), "utf8");
    const opsDoc = readFileSync(path.join(kRepoRoot, "docs", "operations.md"), "utf8");

    expect(
      readme,
      `README.md should name OpenClaw ${pin} as (the current pin)`,
    ).toContain(`**OpenClaw ${pin} (the current pin)`);
    expect(
      opsDoc,
      `docs/operations.md upgrade guidance should name OpenClaw ${pin} as (the current pin)`,
    ).toContain(`**OpenClaw ${pin} (the current pin)`);
    expect(
      opsDoc,
      `docs/operations.md post-relaunch lost-turn row should name (the current pin is ${pin})`,
    ).toContain(`(the current pin is ${pin})`);
  });
});
