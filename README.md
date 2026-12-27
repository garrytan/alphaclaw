# AlphaClaw

[![CI](https://github.com/garrytan/alphaclaw/actions/workflows/ci.yml/badge.svg)](https://github.com/garrytan/alphaclaw/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

AlphaClaw wraps [OpenClaw](https://github.com/openclaw/openclaw) with a browser Setup UI, self-healing gateway watchdog, and Git-backed state sync for Linux and Docker hosts. Run one or more OpenClaw agents from a web dashboard with automatic crash and memory-leak recovery instead of editing config files or rescuing boxes over SSH.

This repository (`garrytan/alphaclaw`) is a maintained fork of [chrysb/alphaclaw](https://github.com/chrysb/alphaclaw) pinning **OpenClaw 2026.12.21**. Install from source or Docker; this fork is not published to npm.

## Quickstart

**Prerequisites:** Linux or Docker, Node.js `>=24.24.0 <25 || >=26.12.1` (Node 22 and 25 are unsupported), Git, and optionally `lsof` (a `/proc` shim handles missing `lsof` on Linux).

**Environment variables:**
- `SETUP_PASSWORD` (required): sets the Setup UI login password. `alphaclaw start` exits with status `1` if it is missing or empty.
- `PORT` (optional, default `3000`): HTTP listen port for the Setup UI and API proxy.
- `ALPHACLAW_ROOT_DIR` (optional, default `~/.alphaclaw`): persistent state root for `.openclaw/`, `.env`, logs, and SQLite databases.
- **To finish onboarding and start the gateway:** add an AI provider key (Anthropic, OpenAI, Gemini, Particle, or others) plus GitHub workspace sync credentials (`GITHUB_TOKEN` and `GITHUB_WORKSPACE_REPO`) in the Setup UI wizard at `http://localhost:3000`. No provider or GitHub token is needed just to boot the Setup UI or run diagnostics.

Clone, install dependencies (`npm ci` builds the Setup UI bundle via its `prepare` hook), and boot against a local state root (`alphaclaw start` listens on `127.0.0.1` outside a container, see `ALPHACLAW_BIND_HOST`; choose a strong password and set `TRUST_PROXY_HOPS=0` when running without a reverse proxy):

```bash
git clone https://github.com/garrytan/alphaclaw.git
cd alphaclaw
npm ci
SETUP_PASSWORD='<your-password>' TRUST_PROXY_HOPS=0 node bin/alphaclaw.js start --root-dir ~/alphaclaw-demo --port 3000
```

### Worked example (verify health and diagnostics)

In a second terminal inside the cloned `alphaclaw` directory, probe the unauthenticated health endpoints and run the read-only CLI diagnostic bundle against the same state root (wait about 5 to 10 seconds after startup so the boot report is written):

```bash
curl -s http://127.0.0.1:3000/health
# {"status":"starting","gateway":"starting"}

curl -s -w "\nHTTP %{http_code}\n" http://127.0.0.1:3000/health/ready
# {"status":"starting","gateway":"starting"}
# HTTP 503

node bin/alphaclaw.js diagnose --root-dir ~/alphaclaw-demo
# # AlphaClaw diagnose
# - mode: cli (disk only)
# ...
# - sections: 13 — live 4, disk 8, unavailable 1 (watchdog)
# - current boot verdict: consistent
```

`/health` returns HTTP `200` whenever the admin server is reachable (even before onboarding finishes), so orchestrators do not restart-loop a fresh box. `/health/ready` returns HTTP `503` until onboarding completes and the OpenClaw gateway is healthy. Open `http://localhost:3000` and sign in with `SETUP_PASSWORD` to finish onboarding and launch the gateway.

### Docker deployment

Run `npm ci` first (so `npm pack` can run its `prepack` UI build). Because `.dockerignore` excludes `*.tgz` from the repo root, stage [`Dockerfile`](Dockerfile) and the packed tarball into a temporary build context (matching `tests/container/container-helpers.js`):

```bash
ctx="$(mktemp -d)"
cp Dockerfile "$ctx/Dockerfile"
npm pack --pack-destination "$ctx" >/dev/null
mv "$ctx"/alphaclaw-*.tgz "$ctx/alphaclaw.tgz"
docker build -t alphaclaw "$ctx"
rm -rf "$ctx"
docker run -d --restart=unless-stopped -p 127.0.0.1:3000:3000 -e SETUP_PASSWORD='<your-password>' -e TRUST_PROXY_HOPS=0 -v alphaclaw-data:/data alphaclaw
```

The reference [`Dockerfile`](Dockerfile) builds on `node:24.24.0-slim` with `tini`, `tmux`, `lsof`, and the pinned Claude Code CLI for local rescue. Keep `--restart=unless-stopped` (or `--restart=always`) because container self-updates exit and rely on Docker to respawn the process, and keep `TRUST_PROXY_HOPS=0` without a reverse proxy (default `1` assumes one proxy writing `X-Forwarded-For`). See [Setup, Deployment, UI, and CLI](docs/setup-and-deployment.md) for Render, Railway, normal-user installs, and resource autotuning.

## What AlphaClaw Manages

| Area | What it does |
| --- | --- |
| **Setup UI and Chat** | Password-protected Preact dashboard for onboarding, multi-agent switching, durable browser chat, file browsing, schedules, usage, and beta Team Access. |
| **Watchdog and Recovery** | Monitors gateway liveness and `/readyz`, runs crash-loop and memory-leak restarts, auto-tunes heap/DB limits to host RAM, runs Drift Doctor checks, and alerts via Telegram or Slack. |
| **Git-Backed State** | Commits and pushes `.openclaw/` workspace changes on demand via `git-sync` (and on an hourly cron in root/Docker installs where `alphaclaw` is installed on `PATH`), with per-checkout GitHub credential routing and push checks. |
| **Integrations and Proxies** | Manages Telegram forum topics, Discord, WhatsApp QR linking, Slack read-only OAuth, Google Workspace via GBrain broker, webhooks, Agent Relay MCP, OpenAI-compatible `/v1` proxy, A2A peers, and Agent Administration. |
| **Local Rescue** | Launches a detached `tmux` `claude remote-control` session behind revocable `/rescue/<token>` links for admins. |
| **No Lock-In** | Stores standard OpenClaw files under `ALPHACLAW_ROOT_DIR/.openclaw`. Remove AlphaClaw and run OpenClaw directly with zero migration. |

## Architecture

```mermaid
graph TD
    subgraph AlphaClaw
        UI["Setup UI<br/><small>Preact + htm + Wouter</small>"]
        WD["Watchdog<br/><small>Crash recovery · Notifications</small>"]
        WH["Webhooks<br/><small>Transforms · Request logging</small>"]
        UI --> API
        WD --> API
        WH --> API
        API["Express Server<br/><small>JSON APIs · Auth · Proxy</small>"]
    end

    API -- "proxy" --> GW["OpenClaw Gateway<br/><small>Child process · 127.0.0.1:18789</small>"]
    GW --> DATA["ALPHACLAW_ROOT_DIR<br/><small>.openclaw/ · .env · logs · SQLite</small>"]
```

## CLI Commands

Common commands below (in a source checkout, replace `alphaclaw` with `node bin/alphaclaw.js`; bare `alphaclaw` is on `PATH` in Docker or after `npm link`). Run `node bin/alphaclaw.js --help` or see [CLI reference](docs/setup-and-deployment.md#cli) for the full catalog:

| Command | Purpose |
| --- | --- |
| `alphaclaw start [--root-dir <path>] [--port <n>]` | Start the Setup UI server, watchdog, and managed OpenClaw gateway (requires `SETUP_PASSWORD`). |
| `alphaclaw diagnose [--root-dir <path>] [--json]` | Print a read-only diagnostic bundle (boot reports, schema state, pidfile, incidents, log tail). |
| `alphaclaw git-sync --message <text> [--file <path>]` | Commit, integrate, and push managed `.openclaw/` changes (requires `GITHUB_TOKEN` and `GITHUB_WORKSPACE_REPO`). |
| `alphaclaw admin manifest` / `alphaclaw admin <METHOD> <path>` | Inspect the agent-admin catalog or call approved local `/api` endpoints. |
| `alphaclaw telegram topics list [--group <id>] [--json]` | List registered, discovered, and stale Telegram forum topics (`telegram topic add` and `telegram topic create` use singular `topic`). |
| `alphaclaw openclaw-package check [--pin <ver>] [--json]` | Verify `ALPHACLAW_OPENCLAW_PACKAGES` without modifying the installed runtime. |

## Limits and Non-Goals

- **Linux and Docker only:** targets Linux containers and servers. macOS local development and Windows are not supported.
- **Pinned OpenClaw version:** runs the exact `openclaw` dependency pinned in `package.json` (`2026.12.21`). In-app OpenClaw version switching is removed; pin moves ship with AlphaClaw updates.
- **Source and Docker fork:** `garrytan/alphaclaw` is maintained separately from upstream [chrysb/alphaclaw](https://github.com/chrysb/alphaclaw) and does not publish to npm.
- **Single-host supervisor:** supervises one local OpenClaw gateway on `127.0.0.1:18789` per persistent state directory, not multi-node HA clustering.
- **Memory floor:** allocate at least **2 GB RAM and 1 CPU** in production. 512 MB containers can OOM under normal load when running the server, gateway, cron sync, and sidecars together.

## Development and Testing

```bash
npm ci                     # install dependencies and build lib/public/dist/ (Node 24.24.0+ or 26.12.1+)
npm run build:ui           # rebuild lib/public/dist/ after editing lib/public/
npm test                   # hermetic Vitest suite (fast, no Docker or live gateway)
npm run test:live          # live OpenClaw e2e suite against the pinned runtime
npm run test:container     # Docker build, restart, and self-upgrade container suite
```

CI (`.github/workflows/ci.yml` and `.github/workflows/container-e2e.yml`) requires `test (24)` and the container-e2e `gate` check on `main`; `test (26)` runs as a non-blocking early-warning lane. See [Cloud Container Testing](docs/cloud-testing.md) and [AGENTS.md](AGENTS.md) before modifying runtime code or running container suites.

## Documentation

| Guide | Covers |
| --- | --- |
| [Setup, Deployment, UI, and CLI](docs/setup-and-deployment.md) | Render, Railway, Docker, normal-user installs, Setup UI pages, Particle, Team Access, deleted agents, CLI options, Git sync, and dev test tiers. |
| [Operations, Pin, Watchdog, and Local Rescue](docs/operations.md) | OpenClaw pin lifecycle, Watchdog checks, push/credential verification, fix probes, hooks, required plugins, box lock, deploy behavior, and Claude Code rescue runbook. |
| [Integrations, Agent Admin, Relay, and Proxies](docs/integrations.md) | Agent Administration, Secret Drop, Connect Slack, Agent Relay MCP, Guest Notes, AgentRun reporter, Google Workspace, `/v1` proxy, and A2A peers. |
| [Environment Variables Reference](docs/environment-variables.md) | Complete inventory of server, gateway, watchdog, relay, and integration environment variables. |
| [The Page Only over Tailscale](docs/tailscale-only-page.md) | Closing the page to the internet with Tailscale, what stays public, turning it off, and the sign-in list. |
| [Security Notes](docs/security.md) | Authentication model, secret isolation, and deployment-only environment boundaries. |
| [Upgrade Troubleshooting](docs/upgrade-troubleshooting.md) | Recovery runbooks for boot holds, schema checks, readiness failures, and lost-turn investigations. |
| [Architecture Subsystems](docs/architecture/subsystems.md) | Subsystem contracts, boot lifecycle, and [OpenClaw Pin History](docs/architecture/openclaw-pin-history.md). |
| [Design Docs](docs/designs/) | Deep specs for gateway state, memory, Agent Relay, Agent Admin, required plugins, chat, and [Doctor Plugin Compatibility](docs/openclaw-doctor-plugin-compatibility.md). |

### OpenClaw Version

AlphaClaw runs **OpenClaw 2026.12.21 (the current pin)** with no in-UI version switching. For SQLite schema compatibility, migration guidance, and rollback steps, see [OpenClaw Version](docs/operations.md#openclaw-version) and [Upgrade Troubleshooting](docs/upgrade-troubleshooting.md).

See [CHANGELOG.md](CHANGELOG.md), [CONTRIBUTING.md](CONTRIBUTING.md), [LICENSE](LICENSE) (MIT), and upstream project site [alphaclaw.md](https://alphaclaw.md).
