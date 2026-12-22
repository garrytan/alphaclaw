const { existsSync, readFileSync, statSync } = require("node:fs");
const path = require("node:path");

const kRepoRoot = path.join(__dirname, "..", "..", "..");
// Agent prompts truncate root AGENTS.md at 32,000 chars. Keeping the file
// below 28,000 bytes (target <24 KB) leaves headroom so every coding, merge,
// Express 4, and UI rule reaches every session intact. Deep subsystem and
// OpenClaw pin history belong in docs/architecture/*.md.
const kMaxAgentsMdBytes = 28_000;

const kDocFiles = [
  "AGENTS.md",
  "docs/architecture/subsystems.md",
  "docs/architecture/openclaw-pin-history.md",
];

const extractRelativeMarkdownLinks = (markdown) => {
  const links = [];
  const pattern = /\[[^\]]+\]\(([^)]+)\)/g;
  for (const match of markdown.matchAll(pattern)) {
    const raw = match[1].trim();
    if (
      !raw ||
      raw.startsWith("http://") ||
      raw.startsWith("https://") ||
      raw.startsWith("#") ||
      raw.includes("<") ||
      raw === "url"
    ) {
      continue;
    }
    links.push(raw.split("#")[0]);
  }
  return links;
};

describe("guard: AGENTS.md size and architecture doc links", () => {
  it("keeps root AGENTS.md below the prompt truncation ceiling with core sections intact", () => {
    const filePath = path.join(kRepoRoot, "AGENTS.md");
    const size = statSync(filePath).size;
    expect(
      size,
      `AGENTS.md is ${size} bytes (limit ${kMaxAgentsMdBytes}); move deep subsystem or pin notes to docs/architecture/`,
    ).toBeLessThanOrEqual(kMaxAgentsMdBytes);

    const content = readFileSync(filePath, "utf8");
    for (const section of [
      "## Coding Conventions",
      "### OpenClaw Config Access",
      "### Agent Administration (features.agentAdmin)",
      "### Merge Gate (branch protection on `main`)",
      "### Release Flow (Beta -> Production)",
      "### Runtime Dependency Guardrails (Express 4 vs 5)",
      "### Telegram Notice Format (AlphaClaw)",
      "## UI Conventions",
      "docs/architecture/subsystems.md",
      "docs/architecture/openclaw-pin-history.md",
    ]) {
      expect(content, `AGENTS.md missing required section/reference: ${section}`).toContain(section);
    }
  });

  it("never tells agents how to switch off branch protection", () => {
    const content = readFileSync(path.join(kRepoRoot, "AGENTS.md"), "utf8");
    expect(content).not.toMatch(/enforcement[=:]\s*"?(disabled|evaluate)|break-?glass|--admin\b/i);
    expect(content).toContain("Agents never disable, edit or bypass the ruleset or a required check");
  });

  it("keeps every relative link in AGENTS.md and docs/architecture/*.md resolving on disk", () => {
    const broken = [];
    for (const relDoc of kDocFiles) {
      const absDoc = path.join(kRepoRoot, relDoc);
      expect(existsSync(absDoc), `missing doc file: ${relDoc}`).toBe(true);
      const content = readFileSync(absDoc, "utf8");
      for (const link of extractRelativeMarkdownLinks(content)) {
        const resolved = path.resolve(path.dirname(absDoc), link);
        if (!existsSync(resolved)) {
          broken.push(`${relDoc} -> ${link}`);
        }
      }
    }
    expect(broken).toEqual([]);
  });
});
