const { existsSync, readFileSync, statSync } = require("node:fs");
const path = require("node:path");

const kRepoRoot = path.join(__dirname, "..", "..", "..");
// Every session loads both files in full. Subsystem and OpenClaw pin details
// belong in docs/architecture/*.md.
const kMaxAgentInstructionBytes = 10_000;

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
  it("keeps AGENTS.md and CLAUDE.md together below the size every session pays for", () => {
    const size = ["AGENTS.md", "CLAUDE.md"].reduce(
      (total, name) => total + statSync(path.join(kRepoRoot, name)).size,
      0,
    );
    expect(size).toBeLessThanOrEqual(kMaxAgentInstructionBytes);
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
