# AlphaClaw

Project conventions live in AGENTS.md — read it first.

## Skill routing

When the user's request matches an available skill, invoke it via the Skill tool.

Key routing rules:
- Product ideas/brainstorming → invoke /office-hours
- Strategy/scope → invoke /plan-ceo-review
- Architecture → invoke /plan-eng-review
- Design system/plan review → invoke /design-consultation or /plan-design-review
- Full review pipeline → invoke /autoplan
- Bugs/errors → invoke /investigate
- QA/testing site behavior → invoke /qa or /qa-only
- Code review/diff check → invoke /review
- Visual polish → invoke /design-review
- Ship/deploy/PR → invoke /ship or /land-and-deploy
- Save progress → invoke /context-save
- Resume context → invoke /context-restore
- Author a backlog-ready spec/issue → invoke /spec

## Testing

Run `npm test` (Vitest). UI bundle: `npm run build:ui` after any lib/public/js change.

/ship lanes on this repo use these exact commands: `npm test` (hermetic) and
`npx vitest run tests/server/guards` (guards). `.gstack/pregate.json` maps
both, byte for byte, to CI's `test (24)` job (`ship_lanes_from`, profile
`ci/test-24`), so /ship carries them from the green CI run at the same clean
tree instead of running them again (gstack `docs/pregate.md#ci-carry`). Push
before the lanes run; any other lane command runs locally.

## Merge unification safety

Parallel agent branches on the same subsystem have repeatedly destroyed each
other's freshly merged work here (#13 over #8, #14 over #6, #32 over #29), and a
branch's version number is stale by the time it's ready. On every branch:

- **Before starting, check in-flight PRs for overlap with your target files:**
  `gh pr list --state open --json number,headRefName,files --jq '.[] | "#\(.number) \(.headRefName) \(.files[].path)"' | grep <path-prefix>`
  Never run two concurrent branches against the same subsystem: if an open PR
  touches yours, sequence behind it or take it over.
- **On any conflict or semantic overlap with freshly-merged `main`:** stop,
  `git merge origin/main` FIRST, then list every file where both sides changed
  behavior and reconcile each one explicitly. `main`'s merged semantics win by
  default — never silently keep "mine". Describe the reconciliation
  file-by-file in the PR body. CI re-runs `npm test` on the pushed merge, and
  `npm run test:container` when runtime files changed.
- **Version numbers are claimed at merge time, not branch time.** Renumber
  `package.json`/`package-lock.json`/`CHANGELOG.md` to the next free version in
  the FINAL pre-merge commit — after the last `git merge origin/main`, so CI
  re-runs on that push against the number you actually claim — and stack your
  CHANGELOG entry above the ones that landed while you were out. `package.json`
  is the source of truth; there is no `VERSION` file.
- **The merge step is serialized.** Disjoint subsystems may be developed in
  parallel, but merge `main`, renumber and push for the merge only after the
  previous PR has landed.
- **Removing or skipping a test is declared, never silent.** `test (24)` fails
  when a test file or test disappears, or a passing test becomes skipped, unless
  a commit message in the PR carries a line naming it:
  `Removed-test-file: <file>`, `Removed-test: <file> :: <full name>` or
  `Skipped-test: <file> :: <full name>` (the check prints the exact lines to
  add; a renamed test is a removal plus an addition).
- **Deleting or rewriting code merged within the last 7 days requires a
  "Supersedes recent work" section in the PR body:** name the prior PR, each
  file removed or rewritten, and why replacement beats extension.
