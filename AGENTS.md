## Project Overview

### AlphaClaw Project Context

AlphaClaw is the ops and setup layer around OpenClaw: browser-based Setup UI, gateway lifecycle management, watchdog recovery, and integrations (Telegram, Discord, Google Workspace, webhooks) without manual server intervention.

### Understanding OpenClaw

Inspect OpenClaw internals at `~/Projects/openclaw/src`.

### Architecture At A Glance

Keep root `AGENTS.md` under 24 KB so agent prompts never truncate it. Full subsystem contracts, pin history, and runbooks live in:
- [docs/architecture/subsystems.md](docs/architecture/subsystems.md) — full subsystem contracts and boot/gateway lifecycle model.
- [docs/architecture/openclaw-pin-history.md](docs/architecture/openclaw-pin-history.md) — full OpenClaw pin invariants, repair/watchdog/memory/overseer/doctor/team contracts, and runbooks.
- `docs/designs/` — deep design docs (gateway state/memory, agent relay, agent admin, required plugins, chat, guest notes, context contract, reliability, AgentRun, Telegram topics).
- [docs/cloud-testing.md](docs/cloud-testing.md) · [docs/upgrade-troubleshooting.md](docs/upgrade-troubleshooting.md).

Core layout and load-bearing invariants (do not regress):
- **Layout:** `bin/alphaclaw.js` (CLI), `lib/server` (Express APIs/watchdog/proxy), `lib/public` (Preact+`htm` UI), `lib/setup` (deployed-agent prompts).
- **`/openclaw` Control UI mount (`control-ui-mount.js`, `control-ui-attach.js`, `routes/proxy.js`):** Single owner of `/openclaw`, `ALPHACLAW_CONTROL_UI_MOUNT` (deployment env only), traversal guard, and unauth classification. Pin `gateway.controlUi.basePath=/openclaw` and forward `/openclaw*` verbatim (never strip). Unauth Control UI assets get `401` (never login redirects). `resolveGatewayBrowserOrigin` maps same-origin browser `Origin` (host/port/forwarded https) to canonical `resolveSetupUrl()` without appending custom domains to `allowedOrigins`. Signed-in navigations and 2026.11 SW document refetches (`isServiceWorkerDocumentRefetch`, never `/openclaw/__openclaw__/*`) detour once through `/gateway/attach` with a single-use `alphaclaw_control_ui` pass cookie stripped before forwarding; tokens never ride URLs, redirects, or cacheable responses.
- **Gateway client locality (`proxy-identity.js`):** Sessionless forwards (WS catch-all, A2A, agent card, `/api/*`, `/hooks/*`, `/webhook/*`, `/v1/*`) pass client IP via `X-Forwarded-For` (`gateway.trustedProxies` holds `127.0.0.1`). Exception: team-mode `/v1` stays local after AlphaClaw checks the bearer.
- **Claude Code local rescue (`claude-code-local/`, `routes/claude-code.js`, `routes/rescue-link.js`):** Detached tmux `claude remote-control`, object-bound generation fencing (`session.generation !== gen`), humans-only mutations, redacted agent view, and revocable timing-safe `/rescue/<token>` links (raw claude.ai URLs never cross the API).
- **Agent Relay (`lib/server/relay/`, `lib/plugin/relay-guard/`):** Sha256-pinned `relay-engine` sidecar (`ALPHACLAW_RELAY=off` deployment env), OAuth `/relay/mcp`, one-time owner confirmations (`/relay/confirm/<token>`), Capy OIDC attestation / pinned bindings / Ed25519 liaison keys, and per-call `bridge.db`/`remote.db` trust resolution. Non-owner delegates get no `exec`/`process` (Code Mode QuickJS cells admitted; Node `node:vm` stays `exec`). `classifyKeyRead` blocks relay/guest-writes/credential stores, OpenClaw SQLite DBs, `/proc/*/{environ,cmdline}`, and CLI logins; `classifyAnchor` guards trust-anchor edits.
- **Required plugins (`required-plugins*.js`):** `ALPHACLAW_REQUIRED_PLUGINS` (deployment env only) gates `prepareGatewayLaunch`; missing required plugins hold and stop the gateway until a probe boot loads every id. Override/retry is humans-only.
- **GitHub credentials & push checks (`git-push-checks.js`, `git-credentials.js`, `git-credential-routes.js`):** Run under `gatewayEnv()` with `blankDeniedGatewayEnvKeys` re-applied (never server `process.env`); config names token env vars only (compare/log as hashes only); `store`/`erase` are no-ops; write probes use `--dry-run` matching no ref.
- **Other subsystems ([docs/architecture/subsystems.md](docs/architecture/subsystems.md)):** Model selection health (`model-check/`, read-only), Queued-message notice (`queued-message-notice.js`, fixed line, no content/ids logged), Subagent-spawn ack (`lib/plugin/subagent-ack/`, `subagent-spawn-ack.js`, no `message_sending`, skips collectors & 60 s same-topic deliveries), Connect Slack (`slack-oauth/`, admin cookie only, read-only user token, secret blanked from gateway env), Fix probes (`fix-probes/`, read-only, `allowWrite` refused), Chat (`chat/`, `db/chat-runs/`, `components/chat/`), AgentRun reporter (`lib/plugin/agentrun-reporter/`), Google Workspace (`lib/plugin/google-workspace/`).
- **Boot model:** `bin/alphaclaw.js` starts `lib/boot-placeholder.js`, then the server launches `openclaw gateway run` detached via `requestGatewayLaunch` (`lib/server/gateway.js`), proxies traffic, and runs watchdog supervision/repair.

### Key Technologies

- Node.js `>=24.22.1 <25 || >=26.12.1` (Node 22/25 unsupported); `package.json` `engines.node`, `lib/node-runtime.js` (`kAlphaclawNodeEngines`), `node:24-slim`, and CI `check-latest` setup-node lanes move together.
- Express 4, pinned `http-proxy-3`, `lil-http-terminator`, OpenClaw CLI/gateway, Preact + `htm`, Vitest + Supertest.

## Coding Conventions

### Change Patterns

- Keep edits targeted and production-safe; preserve existing behavior unless asked, reuse existing route/state/UI patterns, and update tests when behavior changes.
- Follow **Merge unification safety** in [CLAUDE.md](CLAUDE.md) before starting and before merging (check open PRs, merge `origin/main` first on conflicts, claim versions at merge time, declare removed/skipped tests).
- Run `npm install` in a fresh checkout before `npm test`. Set `ALPHACLAW_TEST_MAX_WORKERS=2` on shared hosts (default: all cores on <=4-core hosts, `clamp(2..6, cores/2)` above).
- **Structural guards (`tests/server/guards/`):** Never add to `kKnownOffenders` (guards fail CI on new offenders AND stale fixed entries) — use the helpers:
  - `config-writers`: write `openclaw.json`/`alphaclaw.json`/`exec-approvals.json` only via `updateOpenclawConfig`/`writeFileAtomic`.
  - `shell-strings`: no interpolated `exec`/`shellCmd`, `shell: true`, or `sh -c <var>`; use `execFileCmd`.
  - `route-async-wrap`: wrap async Express handlers in `wrapAsync`.
  - `ui-intervals`: no raw `setInterval` in Setup UI; use `usePolling`/`useNowMs`/`useVisibleInterval` (or `watchPopupClosed`).
  - `secret-compare`: compare tokens/passwords/signatures/cookies with `timingSafeStringEqual` (`lib/server/utils/timing-safe.js`), never `===`/`!==` or raw `crypto.timingSafeEqual`.
  - `env-value-logs`: never log env values; log key names or wrap in `redactEnvValue`/`redactSecretText` (`lib/server/utils/redact.js`).
  - `committed-node-modules`: never track any `node_modules` path or symlink into one.
  - `api-route-miss`: unknown `/api` routes return `404 route_not_found` / `405 method_not_allowed` via `api-route-miss.js` ONLY after `requireAuth` (unauth `401`; real routes `403`; gateway `/api` respects `isLocalApiPath`), and every manifest op must have a real route.
  - `agents-md-size`: keeps root `AGENTS.md` under 28 KB (target <24 KB) with valid local links and required sections.
- **Boundary validation:** Validate `agentId`, `accountId`, Google `client` (`isValidAgentId`/`isValidChannelAccountId`, `isValidGoogleClientName`, rejecting `__proto__`/`constructor`/`prototype` via `kReservedIdentifierNames`), pairing `channel` (`kAllowedPairingChannels`), webhook names (`validateWebhookName`), and hook ingress paths (`resolveHookIngress`, logging `[hooks] rejected ingress`), auditing rejections as `[input] rejected` via `input-audit.js`.
- **Test tiers & isolation:**
  - `npm test` is hermetic (excludes `tests/live/**` and `tests/container/**`) under a private `TMPDIR` (`tests/setup-tmpdir.js`; `ALPHACLAW_KEEP_TEST_TMPDIR=1` keeps it) — use `os.tmpdir()`/`fs.mkdtempSync`, never hard-coded `/tmp`.
  - `tests/setup-host-paths-guard.js` fails if tests touch `/usr/local/bin/{git,openclaw}`, `/etc/profile.d/alphaclaw-openclaw.sh`, or `/etc/cron.d/openclaw-hourly-sync`: tests booting `alphaclaw start` point `ALPHACLAW_GIT_SHIM_PATH`, `ALPHACLAW_OPENCLAW_WRAPPER_PATH`, `ALPHACLAW_PROFILE_SNIPPET_PATH` into scratch dirs and set `ALPHACLAW_SKIP_SYSTEM_CRON_INSTALL=true`.
  - `npm run test:live` (`OPENCLAW_LIVE_E2E=1`) drives real pinned OpenClaw with supported Node first on `PATH`: spawn CLIs only via `scrubTestRunnerEnv()`, parse `--json` only via `runCliJson` (`tests/live/live-helpers.js`), and clean scratch roots via `mkTemp` + `afterAll` (never `process.on("exit")`). When live fails while hermetic is green, suspect upstream OpenClaw drift first.

### Cloud container tests

Follow [docs/cloud-testing.md](docs/cloud-testing.md) before declaring the container tier unavailable (`docker info` alone is insufficient under `domain threaded` cgroupv2). Use [scripts/dev/prepare-cloud-cgroups.py](scripts/dev/prepare-cloud-cgroups.py) for separate `/alphaclaw-host` and `/alphaclaw-docker` domains without dropping memory limits, verify `--memory=512m --memory-swap=512m`, keep Node `24.22.1+`/`26.12.1+` first on `PATH`, and run `autotune-container.e2e.test.js` then `npm run test:container` serially.

### Code Structure

- Start decomposed (UI feature folders with `index.js` + `use-*` hooks; server route + service + helper separation) and split growing files before adding unrelated concerns.

### Networking and Fetching

- Use `lib/public/js/lib/api-cache.js` (`cachedFetch`, `getCached`/`setCached`/`invalidateCache`) and `useCachedFetch` for backend reads, keyed by full API URL (with query params) in memory only.
- Use conditional rendering + cache-backed remounts instead of `display:none` panes.
- Use `usePolling` with a stable `cacheKey` and `pauseWhenHidden` enabled; avoid 1–2 s polling without a real-time need.
- Non-fetch timers go through `useVisibleInterval` (never raw `setInterval`); OAuth popup watches use `watchPopupClosed`.
- Prefer SSE (`/api/events/status`) for app-shell status streams (polling fallback); invalidate/refresh cache after mutations.

### OpenClaw Config Access

- Read `openclaw.json` via `readOpenclawConfig` (`lib/server/openclaw-config.js`); never ad-hoc `JSON.parse(fs.readFileSync(...))`.
- Write `openclaw.json` via ONE `updateOpenclawConfig({ mutate })` call (in-place lock, fail-closed `OPENCLAW_CONFIG_UNREADABLE` -> `503 config_unreadable`, atomic write, canonical 2026.10+ `agents.entries` via `canonicalizeAgentsForWrite` — never `agents.list` or on-disk `default` marker; multi-agent rosters use `agents.ownership: "explicit"` + `agents.defaults.systemAgent.agentId`). Never pair `readOpenclawConfigForWrite` with a separate write or raw `writeFileSync`.
- **Fail closed on corrupt state files (`lib/server/utils/config-unreadable.js`):** Write-path readers throw `kConfigUnreadableCodes`; routes reply via `sendIfConfigUnreadable(res, err, { status })` (503 default, 409 on google/gmail/nodes) and record one `config_unreadable` watchdog event per file per process. Missing files stay empty/default; lenient display reads never feed mutations (use `*ForWrite` / strict readers). Extend `kConfigUnreadableProbes` for new guarded files.
- **One public-origin resolver (`lib/server/public-origin.js`):** Every persisted/handed-out URL comes from `resolvePublicOrigin(req)` (canonical env vars, where a set-but-malformed `ALPHACLAW_SETUP_URL`/`ALPHACLAW_BASE_URL` falls back to localhost with a warning and never to the request -> Express trust-proxy headers -> `http://localhost:<PORT>`). Never read `x-forwarded-host` raw elsewhere; tests needing forwarded headers set `app.set("trust proxy", true)`.

### Where To Put Agent Guidance

- **Root `AGENTS.md`:** Repo rules for coding agents (<24 KB); put deep subsystem/pin essays in [docs/architecture/subsystems.md](docs/architecture/subsystems.md) and [docs/architecture/openclaw-pin-history.md](docs/architecture/openclaw-pin-history.md).
- **`lib/setup/core-prompts/{AGENTS,TOOLS}.md`:** Deployed-agent templates merged into workspace `hooks/bootstrap/AGENTS.md` (`TOOLS.md` extras are rejected on OpenClaw 2026.8.1+).
- **`lib/setup/skills/alphaclaw-admin/*.md`:** Deployed `alphaclaw admin` CLI skill fragments (index <=16k, reference <=12k, every file <32 KiB per `tests/server/agent-admin-skill.test.js`).

### Agent Administration (features.agentAdmin)

- **Classify every `/api` route:** Add a descriptor in `lib/server/admin-manifest/domains/<domain>.js` or list in `kUnmanifestedRoutes` with a why-comment (`tests/server/admin-manifest.test.js` enforces).
- **Routing-sensitive ops:** Escalate to confirm via `tierResolver` when a write can change approval delivery targets (e.g. `notifications.update` with `adminTargets`/`preferredChannel`).
- **`requireAdmin` & agent actor:** Agents pass `requireAdmin` ONLY via the private-Symbol frozen grant from `lib/server/agent-admin/grant.js` bound to method, path, and query/body sha256 digests; a missing enforcement layer, forged `req.alphaclawGrant`-style property, or rewritten body fails closed (`403 admin_required`). Never grant on deny/428 or read the Symbol outside `grant.js`.
- **Browse config/secret mutations are `denied`:** `browse.*` mutations resolve to `denied` on `openclaw.json`, `alphaclaw.json`, `devices/`, `.alphaclaw/`, credentials, or agent `auth-profiles.json` (read guards cover `openclaw.json*` and `devices/`). Extend `kProtectedConfigPaths`/`kSecretPathPrefixes` in `domains/browse.js` for new trust-bearing files.
- **Isolation & errors:** `sanitizeAgentErrorBody` scrubs/clamps 4xx and replaces 5xx `error` prose while preserving `code`/`hint`. Unmanifested agent `/api` paths are denied, never proxied. `isAuthorizedRequest(req, { allowBearer })` defaults `allowBearer` to `false` (bearer admitted only inside `/api` `requireAuth`). Use `sanitizeLabel`/`toTableCell` for live strings rendered into skills/prompts.

## Operations

### Merge Gate (branch protection on `main`)

GitHub ruleset on `main`: PRs required (no direct pushes), squash-only, required conversation resolution, non-strict status checks, 0 required approvals (CI is the gate), and required checks `test (24)` and `gate` (container-e2e aggregator). `test (26)` is a non-blocking early-warning lane on PRs (`continue-on-error`).
- **Version guard (`scripts/ci/assert-version-advances.mjs`):** Every PR (including reverts) must strictly advance `package.json` version over `main`; claim final version at merge time (`package.json` is source of truth; no `VERSION` file).
- **Soak window removed (v0.9.65):** Do not resurrect `soak.yml`.
- **Tags (`tag-release.yml`):** Every `main` push tags `v<version>` and fails loudly on duplicate-version collisions.
- **No bypass:** Agents never disable, edit or bypass the ruleset or a required check, in any situation. Only the repository owner changes it, by hand in GitHub settings; if a merge is blocked, report the blocker and wait.

### Release Flow (Beta -> Production)

Versions bump in-PR and `tag-release.yml` tags on merge — never run `npm version`:
1. Ensure `main` is clean, synced, and tests pass.
2. Beta: `npm publish --tag beta`, then pin exact beta version in `~/Projects/openclaw-railway-template` (`beta` branch) so Docker cache never reuses an older install.
3. Production: `npm publish` (`latest`), then pin `@chrysb/alphaclaw` in `openclaw-railway-template`, `openclaw-render-template` (must track `render-examples/openclaw-render-template` with push access verified), and `openclaw-apex-template` on `main`. Never add `openclaw` `overrides` in templates; run `npm install`, verify `npm ls openclaw` matches AlphaClaw's pin, commit lockfiles, and keep every template Dockerfile on `node:24-slim`.
4. Return templates to `@chrysb/alphaclaw: "latest"`.

### OpenClaw Version (pinned in code)

AlphaClaw runs exactly the `openclaw` version pinned in `package.json`; the pin moves only with an AlphaClaw release (no in-app switching; retired channel state cleans up in the bin phase). Full invariants, watchdog/memory/overseer/doctor/team/channel contracts, and runbooks live in [docs/architecture/openclaw-pin-history.md](docs/architecture/openclaw-pin-history.md) and [docs/upgrade-troubleshooting.md](docs/upgrade-troubleshooting.md):
- **Boot & pidfile:** `openclaw-boot-migration.js` runs `openclaw doctor --fix` once per pin under the boot lease; `server-pidfile.js` prevents concurrent `alphaclaw start`; `alphaclaw diagnose` diagnoses boot/schema failures read-only.
- **Verified stop & relaunch:** `stopGatewayLadder` never signals an unverified PID; automatic relaunches satisfy `docs/designs/gateway-state-model.md`; `ALPHACLAW_GATEWAY_PRELAUNCH_HOOK` is deployment-env only and must be a root-owned non-symlink executable.
- **SQLite & exec approvals:** Never write legacy `exec-approvals.json` on SQLite-era boxes; `ALPHACLAW_OPENCLAW_PACKAGES` is deployment-env only and a relay trust env name.
- **Canonical session keys:** Derive delivery targets only via `lib/server/utils/session-keys.js` (`parseSessionDeliveryRoute`/`getReplyTargetFromSessionKey`) and its UI mirror.

### Runtime Dependency Guardrails (Express 4 vs 5)

AlphaClaw expects Express 4 semantics in its setup API layer. Mutating `/app/node_modules` in-place can hoist `express@5` to the app root and break request/body handling.
Recovery:
1. Pin intended `@chrysb/alphaclaw` in template `package.json`.
2. Rebuild no-cache: `docker compose down && docker compose build --no-cache openclaw && docker compose up -d openclaw`.
3. Verify in container: `node -p "require('express/package.json').version"` is `4.x` and `npm ls express` shows AlphaClaw on `express@4.x` (OpenClaw may keep nested `express@5`).

### Telegram Notice Format (AlphaClaw)

Use for all Telegram notices from AlphaClaw services (watchdog, system alerts, repair notices):
1. Header: `🐺 *AlphaClaw Watchdog*`
2. Headline (no `Status:` prefix): `🔴 Crash loop detected`, `🔴 Crash loop detected, auto-repairing...`, `🟡 Auto-repair started, awaiting health check`, `🟢 Auto-repair complete, gateway healthy`, `🟢 Gateway healthy again`, `🔴 Auto-repair failed`.
3. Append markdown link when URL is available: `... - [View logs](<full-url>/#/watchdog)`.
4. Optional context lines (`Trigger: ...`, `Attempt count: ...`); wrap values with underscores/special chars in backticks (`Trigger: \`crash_loop\``).
5. Author in house format (`*bold*`, `\`code\``, `[label](url)`): `sendTelegramRendered` (`lib/server/utils/telegram-html.js`) renders HTML and falls back to plain text on invalid/400; ONE link grammar (`renderHouseLinks`/`kHouseLinkPattern`) drives Telegram and Slack. Never hand-write HTML or escape at compose time.
6. Classify every call site (`lib/server/notification-policy.js`): tag informational/green notices `verbose: true` and register in `kVerboseNotificationSites`; leave problems untagged (fail-loud default); tag agent-admin audits `audit: true`. Outbox ids must be stable signature keys, never bare timestamps (except documented user-initiated one-shots).

## UI Conventions

Applies to `lib/public/js` and `lib/public/css`.

### Setup UI bundle (esbuild)

- Browser loads `lib/public/dist/` (`app.bundle.js` + chunks) built by `scripts/build-ui.mjs`. Run **`npm run build:ui`** after any UI source change; `npm publish` runs `prepack` -> `npm run build:ui`.

### Component structure

- Arrow-function components/helpers, `kName` constants, helpers at top of file, shared components/icons (`lib/public/js/components/icons.js`). Keep `index.js` presentational; put logic in `use-*` hooks.

### Rendering and composition

- Use `const html = htm.bind(h); return html\`...\`;` with explicit inline spacing (` ${" "}`) around inline tags. Use early return for hidden states, `<PageHeader />`, card shells `bg-surface border border-border rounded-xl`, inset blocks `ac-surface-inset`, and dividers `border-t border-border` (no opacity variants).

### Color and theme tokens

- Read/update [DESIGN.md](DESIGN.md) before UI work. Use semantic Tailwind tokens (`text-body`, `text-fg-muted`, `text-fg-dim`, `bg-field`, `bg-status-error-bg`, `border-status-warning-border`), never raw palette classes; add new roles in `lib/public/css/theme.css` + `tailwind.config.cjs`.

### Buttons

- Tones: `ac-btn-cyan` (primary), `ac-btn-secondary`, `ac-btn-green`, `ac-btn-ghost`, `ac-btn-danger`; disabled `opacity-50 cursor-not-allowed`; compact `text-xs px-3 py-1.5 rounded-lg`.
- `<PageHeader />` uses `ac-btn-cyan`/`ac-btn-secondary` (not ghost). Prefer `<ActionButton />`, `<UpdateActionButton />`, `<ConfirmDialog />` (including wizard footers and multi-step auth, where "finish" stays primary and "start/restart" demotes to secondary once started).

### Dialogs and modals

- Use `<ConfirmDialog />` and `<ModalShell />`: overlay `fixed inset-0 bg-black/70 flex items-center justify-center p-4 z-50`, panel `bg-modal border border-border rounded-xl p-5 ...`, overlay-click + Escape close.

### Inputs and forms

- Reuse `<SecretInput />` and `<ToggleSwitch />`; input `bg-field border border-border rounded-lg ... focus:border-fg-muted`; `font-mono` for technical values/paths; helper text `text-xs text-fg-muted`/`text-fg-dim`; helper links `ac-tip-link`.

### Persisted settings and mutation feedback

- Persisted booleans/selects use `useSavedSetting` (`use-saved-setting.js`, optimistic apply, generation-guarded hydration, `savingRef` lock, loud revert) + `<SavedToggle />` + `<InlineErrorChip />`. One hook instance per settings document, narrowing per-field PATCH bodies so sibling fields never clobber. On `AUTH_STORE_UNREADABLE`, arm one 30 s re-read via `settleStoreUnavailableRecheck` (`store-availability.js`) — never poll a healthy store.
- Show persistent `<InlineErrorChip />` beside reverted controls (toasts are for successes/notices only). Failed initial GET renders disabled + "Couldn't load — Retry".
- State-writing fetches use latest-request-wins guards, never overwrite unsaved drafts, never gate whole cards (`<AsyncSection />`), invalidate/refresh cache after writes, and use per-row pending state.

### Feedback and state

- `showToast(...)` with semantic levels (`success`, `error`, `warning`, `info`), container-relative positioning; portal-backed `Tooltip`/`InfoTooltip`; explicit loading flags; `<LoadingSpinner />`; `<Badge />`; `usePolling`; `readHashQueryParam` (`hash-query.js`); yellow restart banner.
- `warning`/`danger` badges need self-standing labels (never bare "Error"/"Blocked") with required action in visible text/drill-down/label (tooltips don't open on touch). Surface caught errors via `buildErrorEnvelopeModel`/`<InlineErrorChip />`; failed status checks keep last-known state or read "unknown", never fabricate "not connected".

### Shared formatting utilities

- Reuse/extend `lib/public/js/lib/format.js` (`formatX`, `createFormatters(timeZone?)`, `getBrowserTimeZone()`, `x-client-timezone`); no pass-through wrappers. Never call `toLocale*` or `new Intl.DateTimeFormat` outside `format.js` (`tests/frontend/format-conventions.test.js` enforces; allowlisted exception: `Number#toLocaleString` in `components/doctor/helpers.js`; watchdog fixed-width stamps are a non-copied outlier). Label UTC escalation exports "(UTC)". Server timezone math lives in `lib/server/utils/time-zone.js`.

### Session key utilities

- Reuse/extend `lib/public/js/lib/session-keys.js` rather than duplicating session-key parsing/filtering.

### localStorage keys

- Define standalone `localStorage` keys in `lib/public/js/lib/storage-keys.js` as `alphaclaw.<area>.<purpose>` (never raw inline strings); sub-keys inside `alphaclaw.ui.settings` stay in their consuming file.
