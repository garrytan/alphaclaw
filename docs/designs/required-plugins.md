# Required plugins

`ALPHACLAW_REQUIRED_PLUGINS` names the OpenClaw plugins a box must never run without, for example a plugin that checks who may run tools in a group chat. When one of them is not loaded, AlphaClaw keeps the gateway down (a **hold**) instead of letting Telegram, webhooks or scheduled jobs run without it.

Why this exists: OpenClaw skips an enabled plugin it cannot load (a missing entry file, a `register()` that throws, a dependency that will not import) with only a warning, and the gateway serves without it (openclaw/openclaw#207906). For a guard plugin that means every turn runs unguarded, silently.

## Setting it

Deployment environment only (Render, Railway, Docker env), never `.env`: the agent can edit `.env`, and a guard it can switch off is not a guard. Plugin ids are separated by commas or spaces and compared lowercased, the same way OpenClaw compares plugin policy ids:

```
ALPHACLAW_REQUIRED_PLUGINS=relay-guard,my-chat-guard
```

A token that is not a valid plugin id is kept and can never load, so a typo holds the gateway with a message naming the bad token instead of quietly dropping a guard. Unset or empty turns the feature off and changes nothing.

## How a plugin is checked

1. **Before every launch** (boot, restart, watchdog relaunch, repair, memory restart, scheduled restart, relay restart): a static check reads `openclaw.json`. It says *missing* only when OpenClaw would certainly not load the plugin: `plugins.enabled` is false, the id is in `plugins.deny`, `plugins.entries.<id>.enabled` is false, a non-empty `plugins.allow` leaves the id out, or a `plugins.load.paths` folder whose `openclaw.plugin.json` has the id has no entry file (`package.json` `openclaw.extensions` files, else `index.ts/js/mjs/cjs`). Anything else (a bundled or installed plugin, a missing `entries` row, a TypeScript entry) is left to the next step. A missing verdict refuses the launch before anything is stopped, so a restart leaves the old gateway serving. While a gateway is serving, that refusal holds nothing (the serving gateway is checked by the steps below, and a hold could never be cleared by a probe while it runs); the owner gets one notice per cause that the restart was refused and its change is not live. With no gateway serving, the refusal enters the hold.
2. **When the gateway starts**: OpenClaw logs `http server listening (N plugins: a, b; 1.2s)` once its plugins have loaded, listing only the ones that loaded. A required id missing from that list holds and stops the gateway at once. If the line does not carry the list (another OpenClaw build), the first `plugins.list` answer decides.
3. **While it runs**: every 60 s AlphaClaw asks the gateway for `plugins.list`; only `runtime.state: "active"` counts. A running gateway must say *missing* twice, at least 30 s apart, before it is held, so a hot reload swapping plugin registries is not read as a loss.

<a id="hold"></a>

## The hold

While held:

- every launch path is refused (the launch gate sits in `prepareGatewayLaunch`, which every launch awaits), and restart and repair requests answer `409` with `code: "required_plugins_hold"`, the missing ids, the fix and `recovery` telling an agent to ask a person instead of retrying;
- `/hooks` and `/webhook` answer `503` with `Retry-After: 60` and `code: "required_plugin_unverified"`;
- AlphaClaw itself, the setup page, `/health` (200, `status: "degraded"`, `gateway: "held"`, `reason: "required_plugin_missing"`) and the rescue session stay up;
- the owner gets one notice naming the plugin and why, and the Health page shows a banner with **Retry** and **Run without it until the next restart**;
- the Doctor shows a P1 card.

The hold is saved to `<alphaclaw dir>/required-plugins-hold.json` (0600, owned by AlphaClaw's user, tied to the exact list), so an AlphaClaw restart with the same broken plugin launches nothing. A file with another owner, looser mode or another list is ignored.

## Leaving a hold

AlphaClaw retries on its own when the plugin's inputs change (its files under `plugins.load.paths`, its `openclaw.json` entry, or the OpenClaw version; at most once every 5 minutes), and also 30 minutes and then 2 hours after the hold. A person can press **Retry** at any time; it runs even when nothing changed.

Every retry runs the static check, then a **probe boot**: a throwaway gateway on a free loopback port with channels, providers, cron, Gmail watch, canvas, browser control and model prewarm switched off (`OPENCLAW_SKIP_*`), which only loads plugins and logs its listening line. Only when that line lists every required plugin does AlphaClaw clear the hold and launch the real gateway through the normal restart path. A probe that never logs the line within 180 s, or lists a plugin as absent, keeps the hold and says why.

**Run without it until the next restart** lets exactly the next launch through without the check, tells the owner, and ends at the following gateway launch, which checks again. Retry and Run without it are for people signed in to the setup page only: the agent's bearer gets `403 required_plugins_person_only`, and the admin manifest denies both.

## Webhooks while unverified

Webhooks pass only while the serving gateway's verdict is *verified* (or a person chose Run without it). Between a launch and its listening line they wait (503). A `plugins.list` call that errors or times out after a verification is *unverified*, never *missing*: the gateway keeps running, webhooks stay open for 5 minutes, then close (503) with one owner notice until an answer confirms the plugins again. Telegram is never stopped for an unverified answer, only for a confirmed miss.

## What this does not cover

- The first seconds of a normal start: OpenClaw starts channels right after its listening line, so a plugin that breaks for the first time on a normal start can see a turn or two before the hold stops the gateway. Every later launch is refused before it starts.
- Pinning a plugin's exact files (`id@sha256`) is not done yet; a plugin that loads but was edited still counts as loaded.
- Agent-to-agent sends through `sessions_send` that never reach a plugin hook are OpenClaw's half of openclaw/openclaw#207906.

## Code

- `lib/server/required-plugins.js`: parsing, the static check, the listening-line and `plugins.list` readers, the input hash.
- `lib/server/required-plugins-guard.js`: the hold, its timers and file, Retry, Run without it, the webhook gate, the Doctor cards.
- `lib/server/gateway.js`: `checkRequiredPluginsForLaunch` in `prepareGatewayLaunch`, the listening-line observer, `runGatewayPluginProbe`.
- `lib/server/routes/required-plugins.js`: `GET /api/required-plugins/status`, `POST /retry`, `POST /override`.
