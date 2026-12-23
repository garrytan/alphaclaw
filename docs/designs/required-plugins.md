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

1. **Before every launch** (boot, restart, watchdog relaunch, repair, memory restart, scheduled restart, relay restart): a static check reads `openclaw.json`. It says *missing* only when OpenClaw would certainly not load the plugin: `plugins.enabled` is false, the id is in `plugins.deny`, `plugins.entries.<id>.enabled` is false, a non-empty `plugins.allow` leaves the id out, or a `plugins.load.paths` folder whose `openclaw.plugin.json` has the id has neither a `package.json` `openclaw` block nor an `index.ts/js/mjs/cjs` entry, or the `.openclaw/extensions` of a workspace a configured agent runs in holds a plugin with the id and nothing in `plugins.load.paths` can (OpenClaw prefers the workspace one over one installed by hand in the state folder; name the plugin in `plugins.load.paths` to keep it). Anything else (a bundled or installed plugin, a missing `entries` row, a declared `openclaw.extensions` file that is absent, which OpenClaw may still load from `openclaw.runtimeExtensions` or a built `dist/` file) is left to the next step. When several `plugins.load.paths` folders carry the id, one that is fine makes it *ok*, one this check cannot decide makes it *unknown*, and it is *missing* only when every copy is. Plugin metadata is read only from regular files of at most 1 MB, opened without blocking. A missing verdict refuses the launch before anything is stopped, so a restart leaves the old gateway serving. While a gateway is serving, that refusal holds nothing (the serving gateway is checked by the steps below, and a hold could never be cleared by a probe while it runs); the owner gets one notice per cause that the restart was refused and its change is not live. With no gateway serving, the refusal enters the hold.
2. **When the gateway starts**: OpenClaw logs `http server listening (N plugins: a, b; 1.2s)` once its plugins have loaded, listing only the ones that loaded. A required id missing from that list holds and stops the gateway at once. So does OpenClaw's `duplicate plugin id detected … will be overridden by workspace plugin` line for a required id, which it logs before that one whatever form the plugin has; the probe start that clears a hold reads it too. If the line does not carry the list (another OpenClaw build), the first `plugins.list` answer decides.
3. **While it runs**: every 60 s AlphaClaw asks the gateway for `plugins.list`; only `runtime.state: "active"` counts. While a managed gateway is still cold-booting (its listening line has not logged and `/readyz` is not yet ready), `while_running` verification waits up to the gateway readiness budget (`GATEWAY_RESTART_READY_TIMEOUT`, 300 s default) so slow multi-plugin cold loads (where OpenClaw binds its port before finishing `plugins.runtime-post-bind`) never self-hold mid-boot; webhooks stay closed (`503`) throughout. As soon as `http server listening` logs, `/readyz` turns ready, or the startup grace ceiling expires without loading every required plugin, the gateway is held and stopped immediately. Once verified and running, a gateway must say *missing* twice, at least 30 s apart, before it is held, so a hot reload swapping plugin registries is not read as a loss.

<a id="hold"></a>

## The hold

While held:

- every launch path is refused (the launch gate sits in `prepareGatewayLaunch`, which every launch awaits), and restart and repair requests answer `409` with `code: "required_plugins_hold"`, the missing ids, the fix and `recovery` telling an agent to ask a person instead of retrying;
- `/hooks` and `/webhook` answer `503` with `Retry-After: 60` and `code: "required_plugin_unverified"`;
- AlphaClaw itself, the setup page, `/health` (200, `status: "degraded"`, `gateway: "held"`, `reason: "required_plugin_missing"`) and the rescue session stay up;
- the owner gets one notice naming the plugin and why (its id and a typed reason such as `not_loaded` or `service-failed`; a plugin's own error text never reaches the hold file, notices or status, since it can carry a credential), and the Health page shows a banner with **Retry** and **Run without it until the next restart**;
- the Doctor shows a P1 card;
- no gateway may serve: a hold whose stop failed, or a saved hold that finds a gateway running after an AlphaClaw restart, stops it again every minute and tells the owner once, and the status and banner say the gateway is still serving instead of stopped.

The hold is saved to `<alphaclaw dir>/required-plugins-hold.json` (0600, owned by AlphaClaw's user, tied to the exact list), so an AlphaClaw restart with the same broken plugin launches nothing. A file with another owner, looser mode or another list is ignored.

## Leaving a hold

AlphaClaw retries on its own when the plugin's inputs change (its files under `plugins.load.paths`, a workspace plugin with its id, its `openclaw.json` entry, or the OpenClaw version; at most once every 5 minutes), and also 30 minutes and then 2 hours after the hold. A person can press **Retry** at any time; it runs even when nothing changed.

Every retry runs the static check, then a **probe boot**: a throwaway gateway bound to loopback (`--bind loopback`, whatever `gateway.bind` says) on a free port, reaped by AlphaClaw's shutdown, with channels, providers, cron, Gmail watch, canvas, browser control and model prewarm switched off (`OPENCLAW_SKIP_*`), which only loads plugins and logs its listening line. Only when that line lists every required plugin does AlphaClaw clear the hold and launch the real gateway through the normal restart path. A probe that never logs the line within the probe timeout (`max(180 s, GATEWAY_RESTART_READY_TIMEOUT)`, 300 s default), or lists a plugin as absent, keeps the hold and says why. A probe that is still in its prelaunch when AlphaClaw shuts down never starts, and a retry whose probe finishes after shutdown began never launches the gateway.

The listening line names the plugins that loaded, not their runtime state. So when `plugins.list` put the gateway on hold because a loaded plugin was not active (for example `service-failed`), the relaunch after a passing probe is on probation: its listening line does not verify it, webhooks stay closed, and the first `plugins.list` answer decides. If that answer still says the plugin is not active, the gateway goes back on the same hold, with the same automatic retry schedule, so a retry cannot reset the clock or flap the box, and the owner (last told the gateway was starting) hears of the hold again. The probation mark is kept on the hold and in its saved file, so a failed retry in between (whose probe reports the plugin `missing`) or an AlphaClaw restart does not drop it. The saved file stays, marked relaunched, until `plugins.list` confirms the relaunch, so an AlphaClaw restart in that window also waits for that answer and keeps the same schedule. A hold file written before the mark existed is read as on probation when the hold came from `plugins.list` (`while_running`).

Retry reports a relaunch that fails instead of success, and the owner's "starting" notice goes out only after the relaunch started. **Run without it until the next restart** is refused while a retry is checking, is dropped (and the hold restored) when its relaunch fails, and otherwise lets exactly the next launch through without the check, tells the owner, and ends when the following gateway launch, which checks again, logs its listening line. A restart that the check (or a later prelaunch step) refuses leaves it in place, since the gateway it covers keeps serving. Retry and Run without it are for admins signed in to the setup page only: a team member who is not an admin gets `403 admin_required`, the agent's bearer gets `403 required_plugins_person_only`, and the admin manifest denies both.

## Webhooks while unverified

Webhooks pass only while the serving gateway's verdict is *verified* (or a person chose Run without it). Between a launch and its listening line they wait (503). A `plugins.list` call that errors or times out after a verification is *unverified*, never *missing*: the gateway keeps running, webhooks stay open for 5 minutes, then close (503) with one owner notice until an answer confirms the plugins again. This holds for every episode: a later gateway that verified from its listening line closes webhooks again after 5 more minutes of errors, and the owner hears of it again. A `plugins.list` answer from a gateway that a restart replaced while it was being asked is ignored. Telegram is never stopped for an unverified answer, only for a confirmed miss.

## What this does not cover

- The first seconds of a normal start: OpenClaw starts channels right after its listening line, so a plugin that breaks for the first time on a normal start can see a turn or two before the hold stops the gateway. Every later launch is refused before it starts.
- Pinning a plugin's exact files (`id@sha256`) is not done yet; a plugin that loads but was edited still counts as loaded.
- Agent-to-agent sends through `sessions_send` that never reach a plugin hook are OpenClaw's half of openclaw/openclaw#207906.

## Code

- `lib/server/required-plugins.js`: parsing, the static check, the listening-line and `plugins.list` readers, the input hash.
- `lib/server/required-plugins-guard.js`: the hold, its timers and file, Retry, Run without it, the webhook gate, the Doctor cards.
- `lib/server/gateway.js`: `checkRequiredPluginsForLaunch` in `prepareGatewayLaunch`, the listening-line observer, `runGatewayPluginProbe`.
- `lib/server/routes/required-plugins.js`: `GET /api/required-plugins/status`, `POST /retry`, `POST /override`.
