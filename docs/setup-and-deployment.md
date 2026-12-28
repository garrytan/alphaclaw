# Setup, Deployment, UI, and CLI

Full deployment recipes, Setup UI page guide, team access, CLI reference, and local development tiers for AlphaClaw. Back to [README.md](../README.md).

## Deployment Options

### Deploy on Render (recommended)

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/templates/alphaclaw)

Render sponsors AlphaClaw. Use code **`RENDER-ALPHACLAW`** to redeem **$50 in Render credits**. The deployment is maintained in Render's [official AlphaClaw template repository](https://github.com/render-examples/openclaw-render-template).

> **Render sizing:** one AlphaClaw container runs the admin server, the OpenClaw gateway (a second Node.js runtime), up to five `gog` Google Workspace daemons, an hourly git-sync cron, and periodic `npm`/`pnpm` installs during updates. We recommend **at least 2 GB RAM / 1 CPU** (Render `standard` or larger). The `starter` tier (512 MB / 0.5 CPU) can OOM under normal operation and makes every update slower.
>
> **Per-process heap budgets:** if you cap the Node heap, set it on the admin process only (e.g. `node --max-old-space-size=768 bin/alphaclaw.js start` in your start command) rather than via a blanket `NODE_OPTIONS` env var — children would inherit it. AlphaClaw strips memory flags from the gateway's environment so the two processes keep separate budgets (and logs what it stripped). With **resource autotune** (default ON) the gateway's heap is sized automatically from the container's real memory limit, and `GET /api/autotune` reports a recommended admin-process cap for your box (omitted on very small containers, where the honest recommendation is a bigger box). To pin the **gateway's** heap by hand instead, set `ALPHACLAW_GATEWAY_MAX_OLD_SPACE_SIZE=<MB>` (e.g. `8192`) — it applies to the long-running gateway daemon only, never to short-lived `openclaw` CLI calls, and wins over autotune's derived value (the autotune ledger marks that row operator-set). With autotune off and no cap, Node sizes the gateway heap from host RAM (~40% — nearly 50 GB on a 123 GB box).
>
> **Resource autotune runbook:** the Health page's Autotune card (and `GET /api/autotune`) shows what was detected on this container, what was derived, and what's applied — each row says whether a **gateway** restart or an **AlphaClaw** restart (redeploy from your host dashboard) finishes applying it. Pin a single setting with an override (`alphaclaw admin PUT /api/autotune/settings --data '{"overrides":{"gatewayHeapMb":2048}}'`; `null` clears a key), re-probe after a platform resize with `POST /api/autotune/reapply`, turn it off with the card toggle, or — even mid-crash-loop — set `ALPHACLAW_AUTOTUNE_DISABLED=1` in your platform's environment settings. Disabling restores the built-in (pre-autotune) defaults — a gateway restart (and, for body limits and database caches, an AlphaClaw restart) finishes the revert.
>
> **Health checks:** point your platform health check at `/health` (always 200 while the admin server can serve — a wedged gateway is healed by the watchdog, not container restarts). Operators who want strict gateway readiness gating can point it at `/health/ready` instead (503 while the gateway is down; be aware this restarts the container during gateway recovery, and a **fresh, not-yet-onboarded instance also reports 503** — only switch to `/health/ready` after onboarding completes or the container will restart-loop before you can finish setup). Ops signal: if `eventLoop.p99Ms` in `/api/watchdog/resources` stays above 500ms, check recent gateway restarts and workspace size.

### Other deployment options

[![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/deploy/openclaw-fast-start?referralCode=jcFhp_&utm_medium=integration&utm_source=template&utm_campaign=generic)

Set `SETUP_PASSWORD` at deploy time and visit your deployment URL. The welcome wizard handles the rest.

> **Railway users:** after deploying, upgrade to the **Hobby plan** and redeploy to ensure your service has at least **8 GB of RAM**. The Trial plan's memory limit can cause out-of-memory crashes during normal operation.

### Local / Docker

This repository (`garrytan/alphaclaw`) is a maintained fork of upstream [chrysb/alphaclaw](https://github.com/chrysb/alphaclaw) and is not published to npm. Install and run from source (`alphaclaw start` binds `0.0.0.0`, so choose a strong password and set `TRUST_PROXY_HOPS=0` when running without a reverse proxy):

```bash
git clone https://github.com/garrytan/alphaclaw.git
cd alphaclaw
npm ci
SETUP_PASSWORD='<your-password>' TRUST_PROXY_HOPS=0 node bin/alphaclaw.js start
```

To update a clone, stop AlphaClaw, run `git pull` and `npm ci`, and start it again. The in-app update installs from npm only when AlphaClaw was installed from the published `@chrysb/alphaclaw`; the npm package named plain `alphaclaw` belongs to another project.

On a Debian/Ubuntu host also run `command -v lsof || apt-get install -y lsof`: the pinned OpenClaw CLI finds the running gateway through `lsof`, and without it the graceful restart ask (`openclaw gateway restart --wait`) refuses with "No verified gateway process is listening" and every restart goes straight to SIGTERM (AlphaClaw ships a `/proc`-backed shim for the ask when `lsof` is missing; see [`ALPHACLAW_LSOF_SHIM`](environment-variables.md#environment-variables)).

Or build and run with Docker using the reference [`Dockerfile`](../Dockerfile) (run `npm ci` first so `npm pack` can run its `prepack` UI build, then stage the tarball outside the repo root because `.dockerignore` excludes `*.tgz`):

```bash
ctx="$(mktemp -d)"
cp Dockerfile "$ctx/Dockerfile"
npm pack --pack-destination "$ctx" >/dev/null
mv "$ctx"/alphaclaw-*.tgz "$ctx/alphaclaw.tgz"
docker build -t alphaclaw "$ctx"
rm -rf "$ctx"
docker run -d --restart=unless-stopped -p 127.0.0.1:3000:3000 -e SETUP_PASSWORD='<your-password>' -e TRUST_PROXY_HOPS=0 -v alphaclaw-data:/data alphaclaw
```

Reference [`Dockerfile`](../Dockerfile) layout (keep `--restart=unless-stopped` or `--restart=always` because container self-updates exit and rely on the orchestrator restart policy):

```dockerfile
FROM node:24.24.0-slim
RUN apt-get update && apt-get install -y --no-install-recommends git curl procps cron tini tmux lsof ca-certificates && rm -rf /var/lib/apt/lists/*
# Optional: the local Claude Code rescue session needs tmux (above) and the
# pinned claude CLI. Drop this line to degrade to not_installed + cloud fallback.
RUN npm install -g @anthropic-ai/claude-code@2.1.251
WORKDIR /app
ARG ALPHACLAW_PKG=alphaclaw.tgz
COPY ${ALPHACLAW_PKG} /tmp/alphaclaw.tgz
RUN npm install --omit=dev /tmp/alphaclaw.tgz && rm /tmp/alphaclaw.tgz
# Fail the build, not the first boot, if the base image's Node is below
# AlphaClaw's floor (>=24.24.0, the December 2026 Node.js security release).
RUN node -e "require('/app/node_modules/alphaclaw/lib/node-runtime').assertSupportedNodeVersion()"
ENV PATH="/app/node_modules/.bin:$PATH"
ENV ALPHACLAW_ROOT_DIR=/data
EXPOSE 3000
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["alphaclaw", "start"]
```

The container E2E suite (`npm run test:container`) builds and boots this exact [`Dockerfile`](../Dockerfile) from a packed checkout, including the toolchain for the [local rescue session](operations.md#local-rescue-session-preferred-when-set-up).

If the container's port is published straight to the internet or your LAN
(`docker run -p 3000:3000` with no reverse proxy in front), set
`TRUST_PROXY_HOPS=0`. The default `1` assumes one proxy that writes
`X-Forwarded-For`; with no proxy that header comes from the client, which can
then pose as a new address. The sign-in limit ignores the header from a client
that connects directly, but other address-based features still believe it.
Behind one proxy (Caddy,
nginx, Traefik, a platform router) keep the default, and count every hop if
there are more.

### Running as a normal user

`alphaclaw start` provides three binaries: the git auth shim (`git`), a `systemctl` shim when the machine has none, and the `gog` Google Workspace CLI when it is missing. As root (the Docker images) they go to `/usr/local/bin`, as before. As any other user they go to `<ALPHACLAW_ROOT_DIR>/bin`, which AlphaClaw puts first on `PATH` for itself and everything it starts (the gateway, Doctor, `openclaw` and `alphaclaw` CLI calls), so a normal-user install never writes `/usr/local/bin` or shadows the machine's git. `ALPHACLAW_GIT_SHIM_PATH` still overrides the git shim's path. A git shim an earlier version left at `/usr/local/bin/git` for this same install is removed at boot; any other file there is left alone. The operator-shell wrapper and `/etc/profile.d` snippet are still root-only (or written to `ALPHACLAW_OPENCLAW_WRAPPER_PATH` / `ALPHACLAW_PROFILE_SNIPPET_PATH`), and as a normal user they also put `<ALPHACLAW_ROOT_DIR>/bin` first on `PATH`. The scheduled sync's `/etc/cron.d` entry needs root as before, and it does not need these binaries: `alphaclaw git-sync` runs the real git with its own askpass.

## Setup UI

The sidebar groups pages by task. Home and Chat come first, then your agents, **Operate** (Health, Doctor, Schedules, Usage, plus the Open Claude Code and Dashboards launchers, admins only), **Connect** (Channels, Groups, Integrations, Relay) and **Settings** (Models & keys, Environment, Team). The icon tabs at the top of the sidebar switch it between this menu, the Browse file tree and the Chat session list. Webhooks, Nodes and the Telegram workspace are opened from the pages that own them. Links to the old names (`#/general`, `#/watchdog`, `#/cron`, `#/envars`) still open the renamed pages, query included.

| Page          | What it manages                                                                                                          |
| ------------- | ------------------------------------------------------------------------------------------------------------------------ |
| **Home**      | Status and next steps: a one-line headline, a status strip (gateway, watchdog, incidents in 7 days, spend in 30 days), Attention (device approvals, data upgrade, Drift Doctor, prompt hardening, pin drift, sync off), Finish setting up, Coming up (next scheduled jobs), Agents, a Channels summary, and This box (versions and update, one-click OpenClaw dashboard that opens signed in, hardening state, Back up now, repo sync schedule) |
| **Chat**      | Talk to your agents from the browser: sessions per agent in the sidebar's Chat list, live run status, and relay conversations shown read-only |
| **Agents**    | One page per agent (listed in the sidebar): overview with its model and 7-day activity, tools, channel bindings and sessions; add, edit, set as default and delete |
| **Health**    | Health monitoring, live status narrative, incident history, optional AI incident overseer, resource autotune card, gateway memory trend + leak-detection settings, auto-repair toggle, notifications, event log, live log tail, interactive terminal |
| **Doctor**    | Drift Doctor workspace health review — LLM scan plus deterministic environment checks, model-drift checks (outdated model bindings, invalid model codings, context-limit drift, and skills still steering the agent toward old models), and bridged `openclaw doctor` findings, a context-budget meter against OpenClaw's real injection budget with self-explaining Blocked/Dropped/Truncated chips, opt-in scheduled scans, configurable scan limits, and queued fixes you can dispatch to your agent in the chat you pick |
| **Schedules** | Cron job management, interactive rolling calendar, run-history drilldowns, trend analytics, and per-run usage breakdowns |
| **Usage**     | Token summaries, per-session and per-agent cost and token breakdown with source/agent dimension comparisons              |
| **Open Claude Code** | (launcher, admins only) Opens a Claude Code session in a new tab: the local rescue session on the box when it is set up, otherwise a claude.ai routine or plain claude.ai/code (see [Open Claude Code Launcher](operations.md#open-claude-code-launcher)) |
| **Dashboards** | (launcher, admins only) Opens OpenClaw's session dashboards in a new tab, signed in                                     |
| **Channels**  | Channel accounts (add, edit, delete, WhatsApp QR linking), chat pairing approvals and device approvals |
| **Groups**    | Telegram groups your agent is in, sorted by rule (waiting for you, custom, approved, trusted people, silent, blocked): change a group's rule with a preview of the openclaw.json change, test who the agent would answer, pick trusted people by name and confirm once (one save for the group and those people, with the host told when `ALPHACLAW_TELEGRAM_HOST_CONSENT_HOOK` is set), see names from an exported directory file (display only), and the people blocked in every group |
| **Integrations** | Google Workspace, feature health (memory embeddings, audio transcription), the OpenAI-compatible API and Agent Administration toggles, and links to Webhooks and Nodes |
| **Relay**     | The [Agent Relay](integrations.md#agent-relay): its health, the agents on it, anything that failed, the message log, and the approved remote connections |
| **Models & keys** | AI provider credentials (Anthropic, OpenAI, Gemini, Particle, Mistral, Voyage, Groq, Deepgram) and model selection       |
| **Environment** | Environment variables — view, edit, add — with gateway restart prompts                                                   |
| **Team**      | Member accounts, invites, roles, and a who's-online roster (beta) — enable wizard applies the gateway change and verifies login end to end |
| **Browse**    | (sidebar mode) File explorer for workspace visibility, inline edits, diff review, and Git-backed sync                   |
| **Webhooks**  | (from Integrations) Webhook endpoints, transform modules, metadata-only request history, OAuth callbacks, Gmail watch delivery flows   |
| **Nodes**     | (from Integrations) Guided local-node setup for VPS deployments, per-node browser attach, reconnect commands, and routing/pairing controls   |
| **Telegram**  | (from Channels) Telegram workspace: forum topics, their agents and health, and the agent and subagent concurrency limits |

## Particle (particle-1)

[Particle](https://particle.ai)'s Particle-1 is available as `particle/particle-ai/particle-1` on every install. The pinned OpenClaw bundles no Particle provider, so AlphaClaw configures it: set `PARTICLE_API_KEY` (Models & keys page, onboarding, Environment, or the deployment env; keys start with `pai-` and come from platform.particle.ai) and AlphaClaw writes this block into `openclaw.json` at boot, onboarding and every save that changes the key:

```json
"models": { "providers": { "particle": {
  "baseUrl": "https://api.particle.ai/v1",
  "api": "openai-completions",
  "apiKey": "${PARTICLE_API_KEY}",
  "models": [{
    "id": "particle-ai/particle-1", "name": "Particle-1", "reasoning": true, "input": ["text", "image"],
    "contextWindow": 1048576, "maxTokens": 131072,
    "cost": { "input": 0.25, "output": 1, "cacheRead": 0.03, "cacheWrite": 0 },
    "compat": {
      "supportsTools": true, "supportsUsageInStreaming": true, "supportsPromptCacheKey": true,
      "supportedReasoningEfforts": ["none", "low", "high", "max"],
      "reasoningEffortMap": { "off": "none" }
    }
  }]
} } }
```

- **The key never enters the file.** The block refers to the env var, which the gateway reads from its own environment, so setting or replacing the key needs a gateway restart (the restart banner says so). A key that is unset, blank or `placeholder` writes nothing, and AlphaClaw never removes the block.
- **AlphaClaw owns only what it writes** (`baseUrl`, `api`, `apiKey` and the `particle-ai/particle-1` row). Keys you add (a `timeoutSeconds`, more model rows) are kept. Change an owned key and the block becomes yours: AlphaClaw stops updating it and **Check models** says so, and names the host when `baseUrl` no longer points at `api.particle.ai`, because that host receives the key.
- **Thinking levels.** OpenClaw sends `reasoning_effort`: `/think off` is `none`, `minimal`/`low`/`medium` are `low`, `high` is `high`, `max` is `max`. Particle has no `adaptive`. AlphaClaw makes Particle think on `high` by default: at each gateway launch it sets `params.thinking: "high"` in the `agents.defaults.models["particle/particle-ai/particle-1"]` row (which choosing the model creates), unless that row already sets `thinking` or `agents.defaults.thinkingDefault` is set. Without it OpenClaw's default sends `low`. Set your own `params.thinking` there to change it; AlphaClaw never overwrites it and never creates the row.
- **The model id is `particle-ai/particle-1`**, the id Particle lists and answers with and the one OpenClaw's own Particle plugin (`@openclaw/particle-provider`) writes. Earlier AlphaClaw releases wrote the short alias `particle-1`; with that plugin installed, the first config change made through the running gateway (`openclaw config set`, or the dashboard) renamed the row but not the `particle/particle-1` settings, so AlphaClaw took the block for your edit and stopped updating it, and **Check models** no longer found the model in it. At boot AlphaClaw renames a `particle-1` row it wrote and moves every `particle/particle-1` ref in `openclaw.json` (primary, fallbacks, the models list, heartbeat, subagent, compaction, decision and failover models for the defaults and each agent, plus per-channel model overrides, hook models and the exec reviewer) to the new id; `modelPolicy.allow` entries move at the next gateway launch, like any model policy change. A `particle-1` row you edited is left alone, and so are its refs. A chat switched with `/model particle/particle-1` and a cron job naming that model keep the old id, because OpenClaw stores them itself, so pick `particle/particle-ai/particle-1` there again.
- **No context cap.** OpenClaw compacts against the full 1M window. Particle caches repeated prompt prefixes (billed at $0.03/M), though a hit is not guaranteed.
- **Check models** probes Particle with thinking off and a 45 s timeout (Particle queues requests under load). An empty balance (402) is reported as a billing problem, 503/504 as a provider outage, and a probe that times out while the model list answers as a busy queue.
- **Model policy.** On a box whose `openclaw.json` has `agents.defaults.modelPolicy.allow` (or an agent's own list), OpenClaw refuses a model that list does not name, even one in the Models & keys page. AlphaClaw adds the models you pick to the list that governs them, but only at the next gateway launch: on OpenClaw 2026.10.8 and later (checked through 2026.10.9; GST-122) changing `modelPolicy` while the gateway runs interrupts running work (a background command's result never reaches the agent). Until the restart, the save says which models wait for it and the restart banner shows **Model policy update waits for a restart**.

## Deleted agents' data

**Delete Agent** (Agents tab) asks the running OpenClaw gateway to delete the agent through OpenClaw's own `agents.delete` (with `deleteFiles: true`). OpenClaw removes the agent from `openclaw.json` with its channel bindings, cron jobs and exec approvals, drops its session rows and its entry in the agent database registry, and moves its database, transcripts and workspace to a Trash folder (`<ALPHACLAW_ROOT_DIR>/.Trash`, the gateway's home, on a Linux box). The gateway keeps serving the other agents and does not restart. AlphaClaw itself removes nothing under the state directory. While the gateway is down, Delete Agent is unavailable; it never falls back to deleting files itself.

**Snapshot.** "Keep a snapshot" is on by default. Before anything is deleted, AlphaClaw saves the agent's chat history with OpenClaw's `openclaw backup sqlite create --agent <id>` (verified with `backup sqlite verify`) and copies its workspace. If the snapshot fails or would not fit on the disk, nothing is deleted. Each snapshot is a folder:

```text
<ALPHACLAW_ROOT_DIR>/archives/agents/<UTC date>-<agent id>-<6 hex>/   (mode 0700)
  manifest.json            agent id, name, model, workspace and agentDir paths, binding and cron counts,
                           sizes, versions, snapshot time, and OpenClaw's answer to the delete
  database/<snapshot id>/  OpenClaw's SQLite snapshot (manifest.json + database.sqlite)
  workspace/               the workspace copy (left out when another agent uses the same workspace)
```

A snapshot holds session content and can hold plugin or auth state, so treat it like the state directory. It is on the same disk (not a backup), outside the state directory and git sync, and never served by the Setup UI. Nothing prunes snapshots; the boot log counts them. Remove a folder you no longer need with `rm -rf`. `archives/agents/.operations/` records each delete so a restart in the middle of one is settled from OpenClaw's deletion record at the next boot.

**Restoring is manual.** From a shell on the box (the `openclaw` wrapper AlphaClaw installs points at the right state directory), with the gateway running:

```bash
A=<ALPHACLAW_ROOT_DIR>/archives/agents/<snapshot folder>
ID=<agent id>
WS=<workspace path from manifest.json config.workspace>
mkdir -p -m 700 <ALPHACLAW_ROOT_DIR>/.openclaw/agents/$ID/agent
openclaw backup sqlite restore "$A"/database/*/ --target <ALPHACLAW_ROOT_DIR>/.openclaw/agents/$ID/agent/openclaw-agent.sqlite
cp -a "$A/workspace" "$WS"
openclaw gateway call agents.create --params "{\"name\":\"$ID\",\"workspace\":\"$WS\"}" --json
openclaw agent --agent "$ID" --message "Verify restored agent" --json
```

`agents.create` registers the restored database and brings the agent back with its sessions. On OpenClaw 2026.12.3+, `agents.create` writes `openclaw.json` before clearing the deletion tombstone, so a gateway reload that races that window can skip publishing the agent's reply runtime; if the verification turn fails with `prepared reply dispatch runtime owner was not published`, restart the gateway and re-run the verification turn. Channel bindings, cron jobs, model and identity are not restored: `manifest.json` lists what the agent had, and you set them again in the Agents tab.

**Reusing an id.** OpenClaw keeps a deleted agent's id reserved until its own agent creation claims it, so the Agents tab refuses to create a new agent under that id. Restore the agent as above, or create a fresh one under the id with the same `agents.create` call without restoring the database. Restoring an `openclaw.json` from before the delete (for example from git) brings the entry back without a usable database: its turns fail with "Agent <id> deletion is in progress; new work is unavailable." Delete it again, or restore it as above.

**Deletion not finished.** When OpenClaw deletes the agent but cannot finish cleaning up its files, the Agents tab shows **Finish deleting**, which sends the same `agents.delete` again without a new snapshot.

**Leftovers from older versions.** Before Delete Agent went through OpenClaw, AlphaClaw removed the agent from `openclaw.json` and deleted its files itself, so OpenClaw kept a registry row for a database it could no longer find, and Doctor warns that the database "is not a configured target". The boot log names these rows ("left by agent deletes from before Delete Agent went through OpenClaw"). AlphaClaw does not remove them.

## Team Access (beta)

The **Team** tab turns a single-password AlphaClaw into a multi-member workspace.

How it works:

- **Real member accounts.** Each teammate signs in with their own email and password. OpenClaw sees who's who — messages are attributed per person, everyone gets their own profile, and the roster shows who's online.
- **Trusted-proxy identity.** With team access on, the gateway switches from shared-token to trusted-proxy auth: AlphaClaw injects the signed-in member's email on every gateway request (HTTP, WebSocket, and webhook paths) and strips client-supplied forwarding headers so identity can't be spoofed.
- **Invites and roles.** Admins invite members with expiring single-use links, set roles, and disable or remove accounts — sessions and gateway authority end together, and the last admin can never be demoted. Invite acceptance is transactional (a failed signup doesn't burn the link). Only a hash of each invite link is stored, so a link shows once, when it is created; **Copy new link** on a pending invite gives an admin a new link for it (the old one stops working). That is also how an invite the agent created gets delivered: the agent's copy is masked and the copy-link action is humans only.
- **Permission boundary.** Members can chat and view status. Updates, secrets, terminals, agents, webhooks, and team management stay admin-only — enforced on every API route, WebSocket, and OAuth callback, with a role-aware nav that hides admin pages.
- **Safe enable + rollback.** The enable wizard explains the security boundary up front, applies the gateway change, restarts, and verifies the login handshake end to end. If the check fails, it attempts to restore the previous setup and verifies the restored login before reporting recovery. A gateway hold or expired lifecycle lease can defer the restart; the result distinguishes saved auth settings from verified gateway recovery. Optional lockdown turns off shared-password login once your own account works (a break-glass env var is included).
- **Deferred member sync is explicit.** Member changes can save while a gateway blocker prevents syncing the authentication roster. After clearing the blocker, an administrator must save the member settings again; restarting alone does not sync the roster.
- **Off means off.** Turning team access off fully ends member access: member sessions and logins stop, and existing shared-password sessions end the moment shared-password login is disabled.
- **Fail closed on a broken config.** If `alphaclaw.json` exists but cannot be parsed, sign-in answers `503 config_unreadable` and every existing session (shared-password and member) is refused until the file is fixed or restored — a corrupt file never silently re-enables shared-password login. `ALPHACLAW_ALLOW_LEGACY_LOGIN=1` on the server is the emergency hatch for shared-password access meanwhile.

Team endpoints live under `/api/team` (`enable`, `disable`, `invites`, `invites/:id/link`, `members`, `presence`); all mutations are admin-only.

## CLI

| Command                                                    | Description                                   |
| ---------------------------------------------------------- | --------------------------------------------- |
| `alphaclaw start`                                          | Start the server (Setup UI + gateway manager) |
| `alphaclaw git-sync -m "message"`                          | Commit, integrate and push the OpenClaw workspace without rewriting the working tree (see [Git sync with other writers](#git-sync-with-other-writers)) |
| `alphaclaw doctor finding complete`                        | Mark a queued Doctor finding fixed after verification |
| `alphaclaw telegram topic add --thread <id> --name <text>` | Register a Telegram topic mapping             |
| `alphaclaw telegram topic create --group <id> --name <text>` | Create a Telegram forum topic and register it |
| `alphaclaw telegram topics list [--group <id>] [--agent <id>]` | List registered, discovered, and stale topics; `--agent` lists the topics that agent's injected reference file is rendered from |
| `alphaclaw diagnose [--json]`                              | Read-only diagnostic bundle from the data volume (boot reports, declared pin vs installed OpenClaw, boot migration, pidfile verdict, state DB schema, incidents, backups, log tail); markdown by default, one JSON line with `--json`. Works with the server down; the same bundle is served live at `GET /api/diagnose`. |
| `alphaclaw admin <METHOD> /api/path`                       | Agent-admin CLI: drive the dashboard API (needs `features.agentAdmin`) |
| `alphaclaw admin manifest`                                 | Print the agent-admin operation catalog       |
| `alphaclaw bobochang <provision\|status\|canary> [--json]` | Provision, inspect, or run the isolation canary for the non-owner `bobochang-kid` agent profile (see `alphaclaw help` for options) |
| `alphaclaw version`                                        | Print version                                 |
| `alphaclaw help`                                           | Show help                                     |

With `--json` (`git-sync`, `diagnose`, `telegram topics list`, `admin`, `bobochang`), stdout carries exactly one JSON document. Every log line goes to stderr, including the boot lines such as `Loaded .env` and a pending self-update's npm output.

### Git sync with other writers

The scheduled sync (`/etc/cron.d/openclaw-hourly-sync` → `alphaclaw git-sync --trigger scheduled`) shares the `.openclaw` checkout with the agent, cron scripts and hooks, so it never rewrites the live working tree:

- **Shared writer lock.** Every sync holds an exclusive `flock` on `<git common dir>/alphaclaw-writer.lock` (normally `.openclaw/.git/alphaclaw-writer.lock`) from preflight to the final fast-forward, waiting up to 120 s for the scheduled run (15 s for syncs triggered by onboarding and settings saves; `--lock-wait` or `ALPHACLAW_GIT_LOCK_TIMEOUT_SECONDS`). The path is fixed. Scripts that write the repo can queue on it:

  ```bash
  LOCK="$(cd "$OPENCLAW_STATE_DIR" && cd "$(git rev-parse --git-common-dir)" && pwd)/alphaclaw-writer.lock"
  # Inside AlphaClaw's own commit (a git hook), the lock is already held: don't wait for it.
  if [ "${ALPHACLAW_GIT_LOCK_HELD:-}" = "$LOCK" ]; then my-commit-push; else flock -o -x -w 120 "$LOCK" my-commit-push; fi
  ```

  `-o` keeps a backgrounded child from holding the lock after your command exits. A wrapper that already holds the lock on fd N and calls `alphaclaw git-sync` exports `ALPHACLAW_GIT_LOCK_FD=N`; the CLI only trusts a fd that really is the lock file.
- **No pull, rebase or stash.** The sync commits first, fetches, and when the remote has moved computes the merge with `git merge-tree` (no working tree, no index, no `MERGE_HEAD`), pushes the merge commit, then fast-forwards the live tree with `git merge --ff-only`. A real conflict means another writer pushed changes to the same files: the sync **holds** instead of merging over them. Nothing is pushed, nothing is left in the tree (no `MERGE_HEAD`, no conflict markers), and the run takes back the commit it just made, so the local branch never diverges from `origin` and another writer's `git pull --ff-only` keeps working; the changes stay uncommitted in the working tree. (If another commit landed on top of the run's commit, the commit stays and the notice says so.) The hold lasts until one writer owns the repository: set `ALPHACLAW_GIT_WRITER_COMMAND` to the other writer's command, turn AlphaClaw's sync off with `ALPHACLAW_GIT_SYNC=off`, or keep the two apart with `ALPHACLAW_GIT_SYNC_PATHS`. If a locally modified file blocks the fast-forward, the push still lands and the next run catches up. Diverged histories need git 2.38+ (`node:24-slim` ships 2.39).
- **Only changed paths are committed.** The sync commits files with working-tree changes (and new untracked files the `.gitignore` whitelist allows). Entries another writer staged but has not touched since stay staged. Set `ALPHACLAW_GIT_SYNC_PATHS` (comma-separated, for example `openclaw.json,cron/,workspace/`) to limit the commit further. The scan never leaves the managed directory, even when `.openclaw` sits inside a larger repository (git's paths are resolved from that repository's top level). Paths travel to git byte for byte as literal pathspecs, so names that are not valid UTF-8, start with a dash or contain glob characters commit like any other. A deleted file whose path is now a folder is left out with a log line instead of failing the whole commit (the folder's new files still commit). A file that disappears while the sync runs makes it read the tree once more.
- **Never committed, whatever `.gitignore` says:** OpenClaw's copies of the state directory (`*.update-captures`, `.openclaw.package-backup-*`, `.openclaw.shim-backup-*`) and the managed directory's `.env`, `.alphaclaw/`, `credentials/`, `identity/`, `devices/` and `agents/`. A new untracked file or folder over 50 MB (`ALPHACLAW_GIT_SYNC_MAX_NEW_MB`) is held back: everything else is pushed, and the held-back paths are reported like a failure (one notification, a watchdog event, a Doctor card, a daily reminder, and a line when they are gone).
- **Nested git repositories are never staged and always reported.** OpenClaw `git init`s every new agent workspace, so a folder with its own `.git` is common. An untracked one (`?? workspace-x/`) is a separate repository: none of its content or history is backed up. A gitlink (mode 160000) backs up a pointer only, and the sync never stages a changed pointer. Both are reported the same way as held-back files (code `nested_repo`, a warning: one notification, a watchdog event, a Doctor card, a daily reminder, and a line when they are gone). The sync never touches a nested `.git`. Files the outer repository already tracks under a folder that later got its own `.git` are ordinary paths to git and keep syncing without a warning.
- **Busy git lock files** (`index.lock`, ref locks) are retried with backoff for up to 60 s.
- **Off the top of the hour.** New installs schedule the sync at a per-install minute (derived from the repo and the managed path; never `:00` or another quarter hour), so it does not collide with the box's other cron jobs. The Auto-sync select in Home's This box card offers Every 30 min, Hourly and Daily at that minute; an existing schedule is never rewritten (a legacy `:00` choice shows as `Hourly · :00`, anything else as `Custom · <expr>`).
- **Turning it off.** When something else owns the repository, set `ALPHACLAW_GIT_SYNC=off` in the Environment page: every AlphaClaw caller stops touching git (see [Environment Variables](environment-variables.md#environment-variables)). To keep AlphaClaw's backup but stay clear of the other writer's files, limit it with `ALPHACLAW_GIT_SYNC_PATHS` instead.
- **What the agent is told.** The injected agent prompt (`hooks/bootstrap/AGENTS.md`) allows only `git pull --ff-only` before work and forbids a plain or rebasing `git pull`, a hand `git merge` or `git rebase`, and force pushes. When the fast-forward or a push is refused because histories diverged, the agent stops and tells the user instead of merging. Set `ALPHACLAW_GIT_WRITER_COMMAND` to name a sanctioned writer: the git rules then become one writer rule set (fast-forward pulls only, commit and push only through the writer, run the writer when the fast-forward fails, stop if it refuses, never merge, rebase or force push) instead of the plain rules with an exception.
- **One engine for every caller.** The Sync button in the Browse sidebar and the models, Telegram and webhook saves all run `alphaclaw git-sync --json`, so they share the lock, the scoped commit and the status file. A busy lock defers the push to the next scheduled run instead of failing the save.
- **Loud refusals.** Every run writes `.openclaw/.alphaclaw/git-sync-status.json`, and Home's This box card shows the last run ("Last synced 5 minutes ago", or the blocking reason and how long it has lasted). A blocked sync (a stranded rebase or merge, a detached HEAD, a lock file that never clears) or a hold against a second writer's conflicting pushes (a warning, not a failure: its Doctor card is P2 and tells the agent not to merge) sends one notification per episode and opens a Doctor card naming the stale state's age and whether a git process still owns it; transient failures (lock busy, push or network errors) notify after 3 runs in a row, and any failure that has lasted a day notifies even if the count is lower (a Daily schedule). While the episode lasts, a reminder and another event follow every 24 hours. The notification, the `git_sync_refused` watchdog event, the Doctor card and the Home page name git's error in one plain sentence (for example `Git could not match "workspace/a.md", a path the sync asked it to commit.`). A recovery line and a `git_sync_recovered` event follow the first successful run.

Exit codes: `0` synced (possibly with a warning), `1` refused or failed, `2` usage, `75` skipped because the lock stayed busy or the run ran out of time.

`--json` prints one `{"gitSync":{"outcome":…,"code":…,"message":…,"action":…,"shortHash":…,"committed":…,"pushed":…,"integration":…,"paths":[…]}}` line on stdout and sends every log line to stderr.

## Development

Release history lives in [CHANGELOG.md](../CHANGELOG.md); contributor setup and
test tiers are in [CONTRIBUTING.md](../CONTRIBUTING.md); open work is tracked in
[TODOS.md](../TODOS.md); design documents (Agent Administration, chat reliability, gateway state
model, the OpenClaw context contract, Telegram topics discovery, and
[reliability ownership](designs/reliability-ownership.md)) live in
[docs/designs/](designs/);
the operator runbook for gateway failure states after a deploy or pin bump
(the removed beta/dev channel, Back up now, incumbent gateways, a gateway that
is up but not ready, state-directory ownership conflicts, expired repair
leases, the prelaunch hook, `alphaclaw diagnose`, auto-repair pauses) is
[docs/upgrade-troubleshooting.md](upgrade-troubleshooting.md);
the OpenClaw Doctor plugin preparation compatibility note is
[docs/openclaw-doctor-plugin-compatibility.md](openclaw-doctor-plugin-compatibility.md);
architecture notes and conventions for coding agents are in
[AGENTS.md](../AGENTS.md).

```bash
npm install
npm run build:ui        # Generate Setup UI bundle, Tailwind CSS, and vendor CSS (required for local runs from a git checkout)
npm test                # Full suite (hermetic — no network)
npm run test:watchdog   # Watchdog-focused suite
npm run test:watch      # Watch mode
npm run test:coverage   # Coverage report

# Live e2e tiers (opt-in; drive the REAL pinned OpenClaw in node_modules and
# catch the dist-coupled contracts a pin bump can break):
npm run test:live       # gateway boot, memory-leak terminal stage, CLI and
                        # gateway-stop contracts, Doctor fix dispatch, Back up
                        # now through `openclaw backup create`, the Control UI
                        # behind /openclaw, and the autotune container smoke
                        # (needs Docker). Needs a supported Node FIRST on PATH.
                        # After an interrupted run: `rm -rf /tmp/alphaclaw-live-*`
npm run test:container  # production-container journeys: boot durability (fresh
                        # boot, docker restart, legacy pidfile thread-ID
                        # collision) and AlphaClaw self-upgrade from v0.9.76,
                        # whose first boot retires the old version-switch
                        # overlay and runs the pin. Needs docker + network; CI
                        # allows 110 minutes.
npm run test:ui:reliability # Chromium recovery, deployment and Gmail journeys
                        # against local fixtures; needs build:ui and
                        # npx playwright install chromium. Reports/screenshots:
                        # .context/wave-browser/ (WAVE_BROWSER_ARTIFACTS overrides)
npm run test:ui:time    # Browser smoke of UI time formatting: real server +
                        # headless Chromium asserting rendered timestamps against
                        # expectations the browser itself computes with the same
                        # Intl presets, so it passes in any locale/timezone
                        # (opt-in; self-skips without a browse CLI — set BROWSE_BIN)
npm run test:ui:claude-code   # Browser smoke of the Open Claude Code launcher
                        # (opt-in; same real-server + Chromium harness)
npm run test:live:claude-code # Fires the REAL configured routine end-to-end —
                        # BILLS one claude.ai session; needs CLAUDE_CODE_ROUTINE_URL
                        # / CLAUDE_CODE_ROUTINE_TOKEN + CLAUDE_CODE_LIVE_FIRE=1
```

The live tier also runs nightly in CI (`.github/workflows/live-e2e.yml`, or
manually via `workflow_dispatch`). A live-tier failure usually means the pinned
OpenClaw behaves differently than AlphaClaw encodes (CLI flags, JSON envelopes,
dist layout) — not that this repo regressed.

Container journeys run in `.github/workflows/container-e2e.yml`. An enabled
container tier fails if Docker is unavailable; a skipped invocation is not
evidence. Cloud sandboxes may lack Docker, and a threaded cgroup
topology can prevent memory-limited containers from starting. Verify an actual
limited container and follow the tested setup in the [cloud testing runbook](cloud-testing.md).
CI or a Docker Desktop/Colima host can also run these checks. The immutable
two-image journey must pass before considering self-upgrade risk covered.

**Requirements:** Node.js ≥ 24.24.0 on Node 24 (the December 2026 Node.js security release), or ≥ 26.12.1 on Node 26 (AlphaClaw refuses to install or start on anything older; Node 22 and 25 have been unsupported since 2026.9.3)

CI (`.github/workflows/ci.yml`) runs the hermetic suite on Node 24 and Node 26. The `main` ruleset requires `test (24)` plus the container-e2e `gate` aggregator; `test (26)` is an early-warning lane (`continue-on-error`) whose failures are reported but do not block a merge until the ruleset lists it as required. A new push to a pull request cancels that pull request's older CI and Container E2E runs; pushes to `main`, scheduled and manual runs, and re-runs each get their own concurrency group, so they are never cancelled or queued.
