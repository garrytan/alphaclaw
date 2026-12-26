# AlphaClaw

AlphaClaw installs, runs and repairs OpenClaw on someone's own server: a browser Setup UI, gateway lifecycle, a watchdog, and integrations. A mistake here can lose a person's data, leak their keys or take their server down.

`bin/alphaclaw.js` is the CLI, `lib/server` the Express server, `lib/public` the Preact + `htm` UI, `lib/plugin` the OpenClaw plugins, `lib/setup` the prompts and skills given to deployed agents (not rules for this repository).

Read the matching part before you change:

| Area | Contract |
|---|---|
| `/openclaw` mount, proxying, relay, rescue links, required plugins, git credentials, Slack, Google, chat | [docs/architecture/subsystems.md](docs/architecture/subsystems.md) |
| Boot, OpenClaw pin and its migration, gateway stop and restart, watchdog, backups, notifications | [docs/architecture/openclaw-pin-history.md](docs/architecture/openclaw-pin-history.md), [docs/designs/gateway-state-model.md](docs/designs/gateway-state-model.md) |
| What an agent may change through `/api` | [docs/designs/agent-admin.md](docs/designs/agent-admin.md) |
| Secrets and who can read them | [docs/security.md](docs/security.md) |
| UI | [DESIGN.md](DESIGN.md) |

## Build and test

- Node `>=24.24.0 <25 || >=26.12.1`. Run `npm install` first; it also builds the UI. Run `npm run build:ui` after a change in `lib/public`.
- While you work: `npx vitest run <test files>`. Before you push: those files plus `npx vitest run tests/server/guards`. CI runs all of `npm test`; on a shared machine set `ALPHACLAW_TEST_MAX_WORKERS=2`.
- `npm test` never starts a real OpenClaw. For the gateway, OpenClaw CLI calls or the pin, also run `npm run test:live`. `npm run test:container` needs Docker; set it up with [docs/cloud-testing.md](docs/cloud-testing.md) before you call it unavailable.
- Tests write only under `os.tmpdir()`. A test that boots `alphaclaw start` points `ALPHACLAW_GIT_SHIM_PATH`, `ALPHACLAW_OPENCLAW_WRAPPER_PATH` and `ALPHACLAW_PROFILE_SNIPPET_PATH` into a scratch folder and sets `ALPHACLAW_SKIP_SYSTEM_CRON_INSTALL=true`, or it overwrites the machine's own files. Live tests start CLIs only with `scrubTestRunnerEnv()`.
- When a guard in `tests/server/guards/` fails, use the helper it names; never add to `kKnownOffenders`.

## Protect data, keys and the running server

- **Never commit** keys, tokens, personal data or anything from a real server, in tests and changelog entries too, nor `node_modules`.
- **Config files:** read `openclaw.json` with `readOpenclawConfig`. Change it in one `updateOpenclawConfig({ mutate })` call, never a read followed by a separate write; it locks, writes atomically and stores agents as `agents.entries`, never `agents.list`. Other state files use `writeFileAtomic`.
- **A state file that can't be read is not empty.** Before writing, read with the strict `*ForWrite` readers and answer with `sendIfConfigUnreadable`; never save over it from a lenient display read. Add new guarded files to `kConfigUnreadableProbes`.
- **Secrets:** never log a value; log the key name or use `redactEnvValue`/`redactSecretText`. Compare with `timingSafeStringEqual`. Tokens never go into URLs, redirects or cacheable responses; the revocable one-time and rescue links are the exception. Git and other child processes get `gatewayEnv()` with `blankDeniedGatewayEnvKeys`, never the server's `process.env`.
- **Input:** validate ids, channel, webhook and Google client names with the existing `isValid*`/`validate*` helpers, which also refuse `__proto__` and the like. Never build a shell string; use `execFileCmd`.
- **Sign-in:** unknown `/api` routes answer 404 or 405 only after `requireAuth`. `isAuthorizedRequest` accepts a bearer only where `allowBearer` is set, inside `/api`. Unauthenticated Control UI files get 401, never a login redirect. Requests without an AlphaClaw session reach the gateway with the client's address in `X-Forwarded-For`; without it every stranger counts as local (the one team-mode exception is in subsystems.md).
- **Public URLs** come from `resolvePublicOrigin(req)`; never read `x-forwarded-host` yourself. Don't fix a custom domain by adding it to `allowedOrigins`.
- **Agents' rights:** every `/api` route needs an entry in `lib/server/admin-manifest/domains/`, or in `kUnmanifestedRoutes` with the reason. An agent passes `requireAdmin` only through the grant in `lib/server/agent-admin/grant.js`; anything missing or altered is refused. New files that hold trust or secrets go into the protected-path lists in `lib/server/routes/browse/path-utils.js`. A write that can move where approvals are sent needs confirmation (`tierResolver`). Agents never clear a required-plugin hold, revoke or change rescue and relay access, or approve their own request.
- **Relay:** people other than the owner get no `exec` or `process`. `classifyKeyRead` and `classifyAnchor` cover every new credential store, database or trust file.
- **Deployment-only settings** (`ALPHACLAW_CONTROL_UI_MOUNT`, `ALPHACLAW_RELAY`, `ALPHACLAW_REQUIRED_PLUGINS`, `ALPHACLAW_GATEWAY_PRELAUNCH_HOOK`, `ALPHACLAW_OPENCLAW_PACKAGES`) are read from the deployment environment, never from a file an agent can edit.
- **Stop and restart:** only through `stopGatewayLadder` and `requestGatewayLaunch`; automatic relaunches through `runVerifiedRelaunch`. Never signal a process that isn't proven to be the gateway. Never write `exec-approvals.json` on a server that keeps approvals in SQLite: it stops all channels.
- **OpenClaw version:** exactly the pin in `package.json`, moved only by an AlphaClaw release. No version switching in the app.
- **Express 4** is what the API needs. Never change `/app/node_modules` in place: it can put Express 5 on top and break request bodies. To recover, pin `@chrysb/alphaclaw` in the template's `package.json`, rebuild without cache (`docker compose build --no-cache openclaw`), start it, and check that `npm ls express` shows 4.x under AlphaClaw.

## Conventions you can't guess

- Telegram and Slack notices are written as `*bold*`, `` `code` `` and `[label](url)` and sent with `sendTelegramRendered`; never write HTML or escape them. Problems stay untagged so they always arrive; routine good news gets `verbose: true` and an entry in `kVerboseNotificationSites`, agent audits get `audit: true`. Outbox ids are stable, not timestamps.
- Take reply targets from `lib/server/utils/session-keys.js`, never from your own parsing.
- UI: colour tokens, never raw palette classes. Fetch with `useCachedFetch`, poll with `usePolling`, save settings with `useSavedSetting`, format dates and numbers in `lib/public/js/lib/format.js`, name `localStorage` keys in `storage-keys.js`. A failed save goes back visibly with an `<InlineErrorChip />`; a failed status check says "unknown", never "not connected".

## Merge unification safety

- Before you start: `gh pr list --state open --json number,title,files`. If an open pull request changes the same subsystem, build on it or wait.
- If `main` changed the same code, `git merge origin/main` and reconcile file by file. What is on `main` wins unless you can say why not; parallel branches have erased each other's work here.

## Land it

1. **A change a revert undoes needs tests and CI, nothing else:** no review, no `/ship`, no `/document-release`. Say in the pull request how to undo it. **A change that can lose or expose data** (deleting, migrations, backups, keys, sign-in, access) also gets a second look at exactly that harm, by someone who didn't write it.
2. Last, after merging `main`, take the next free version in `package.json` and `package-lock.json` (both places) and put a matching entry on top of `CHANGELOG.md`. Every pull request needs one, reverts too.
3. If you removed, renamed or skipped a test, a commit message must name it. CI prints the exact line, such as `Removed-test: <file> :: <full name>` (`describe` and test names joined by a space, not `>`).
4. Required checks are `test (24)` and `gate`; `test (26)` only warns. When they're green and you may merge: `gh pr merge <n> --squash --match-head-commit <sha>`. If `main` took your version meanwhile, renumber first.

Agents never disable, edit or bypass the ruleset or a required check. If a merge is blocked, report it and wait.

Merging only tags the commit `v<version>`. Publishing to npm and updating the deployment templates is separate, done only when the owner asks, with [release-publish](.cursor/skills/release-publish/SKILL.md). Its `npm version` steps are out of date: the version is already set in the pull request, and `main` takes no direct push.
