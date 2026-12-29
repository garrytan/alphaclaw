# Gateway State Model

> **Status (2026-08-29):** M2/M3 shipped in v0.9.37. The normative sections
> (§3–§10) describe what now runs; §2's "as-implemented, pre-M2" survey is
> historical. Issue #123 updates the user recovery contract: Repair and Restart
> always open inspection; busy work never queues a later user intent.
> The plan file referenced below was a working artifact and does not ship in
> this repo.
>
> **2026-09-07 (issue #76, v0.9.77):** §4 row 5's "repair attempts exhausted"
> is now reachable (`runRepair` books `repair/<source>/skipped
> {repair_attempts_exhausted}`; TODOS F015) and the row gained the scoped
> auto-repair pause; §9's Repair contract carries the crash-cause classifier,
> the structural ladder, `reconcileInstalled` and the launch-compatibility
> gate. Known deviation from the #76 plan text: the second hold key it named
> (`versionMismatchHold`) was NOT built — one reason-aware `state.gatewayHold`
> (`kStructuralHoldReasons` vs migration-class reasons) replaced it, so every
> launch path that honoured `gatewayHold` honours the new holds for free. The
> manual-repair deviation above stands.
>
> **2026-10-03 (v0.9.99):** AlphaClaw now runs only the OpenClaw pinned in
> `package.json`. The release channels, apply, rollback, stabilization
> windows, `reconcileInstalled`, the launch-compatibility gate, every
> `gatewayHold` (structural and migration-class), the database
> Verify-and-start flow and the `roll_back` action were removed. The
> structural ladder is `rename_exec_approvals` → `relaunch`; every other
> corroborated version-family cause pauses auto-repair at once (`no_remedy`).
> §4–§9 below describe that contract; mentions of holds, channel applies or
> rollback in §2 and §8 "Current" are historical.

Canonical reference for the AlphaClaw gateway state model: the as-implemented state sources (pre-M2), the target unified model (M2), and the restart pipeline (M3). Implementers of M2.2–M3.x and reviewers of those PRs read this file; the plan (`system-instruction-you-are-working-modular-turing.md`) is the approved source — where current code disagrees with the plan, the plan wins and the code is marked "current code:".

**Reading guide.** §2 is descriptive (what exists today, with file:line refs). §3–§10 are normative (what M2/M3 build). The State × UI matrix (§5) is the single source for UI labels, popovers, and notification copy. The precedence table (§4) is the reducer's contract; the reducer test matrix (M2.2) is generated from it.

> **2026-09 update (post-incident hardening, supersedes the 120s figures below).**
> The restart ready budget is no longer a fixed 120s: it is env-tunable
> (`GATEWAY_RESTART_READY_TIMEOUT`, default 300s, clamped 30–480s,
> `constants.js`), and every restart-class lifecycle-lock hold, the operation
> record's lifetime (with a queue/step keepalive refresh), and the watchdog
> expected-restart suppression windows derive from one shared
> `kGatewayRestartOperationBudgetMs`. A restart that fails now persists a
> redacted evidence tail + cause-line-enriched `errorSummary` on the
> operation record (0600 `alphaclaw-restart-operation.json`), aborts the wait
> early when the restart supervisor dies (with one final readiness probe),
> and a lock-contention failure ("another OpenClaw process owns
> state-lifecycle") appends the live openclaw processes to the evidence —
> upstream's coordinator is an exclusive SQLite transaction held by a live
> process, never a stale file (`openclaw-lock-contention.js`, read-only).
> The pre-M2 defect list below is retained as history.

---

## 2. Current state (as-implemented, pre-M2)

Four status sources exist. None reconciles with the others; each is "correct" per its own machine.

```mermaid
flowchart TB
    subgraph sources["Four unreconciled sources"]
        TCP["TCP probe<br/>isGatewayRunning — gateway.js:260<br/>port connect, 1s socket timeout"]
        WD["Watchdog lifecycle x health<br/>watchdog.js — 6 lifecycles x 4 healths<br/>plus safeMode / suppressed / operationInProgress flags"]
        RR["Restart-required trio<br/>persisted flag file + envRestartPending (in-memory, system.js:42)<br/>+ browseRestartRequired (client-only)"]
        OP["Upgrade operation SSE<br/>operation-events.js — step events, replay on reconnect<br/>used only by channel applies"]
    end
    TCP -- "every 2s snapshot tick (kStatusSnapshotIntervalMs)" --> STATUS["/api/status gateway field<br/>running | starting | not_onboarded<br/>system.js:602-607"]
    WD -- "120s timer (kWatchdogCheckIntervalMs)<br/>degraded retries 5s→30s backoff / 5s during bootstrap<br/>SKIPPED during repairs (watchdog.js:708)<br/>SKIPPED while config-error latched (:701)" --> WSTATUS["watchdogStatus in snapshot"]
    RR -- "on config change / CLI flag write<br/>reason dropped at API (system.js:934-946)" --> BANNER["restart banner"]
    OP -- "event-driven" --> UPGRADE["Upgrade page progress"]
```

Known contradictions this produces (the screenshot bug): TCP says `running` (green, refreshed every 2s) while the watchdog says `crash_loop` (red, waiting for a 120s timer tick that is skipped while `operationInProgress`). Dead-but-onboarded reads as `starting` forever (`system.js:602-607` has no `down`).

### Watchdog machine as implemented

Lifecycle axis (`stopped | running | restarting | crashed | crash_loop | configuration_error`) and health axis (`unknown | healthy | degraded | unhealthy`) mutate together but are stored separately.

```mermaid
stateDiagram-v2
    [*] --> running: start() assumes running with health unknown (watchdog.js 1176)
    running --> restarting: managed child exit while managedOperationActive (relaunch after 10s backoff)
    running --> restarting: expected exit with code 0 or null (50s expected window opens)
    running --> crashed: unexpected managed child exit
    running --> configuration_error: exit code 78 EX_CONFIG latch (watchdog.js 1011-1063 — rollback path may intercept to crashed)
    crashed --> running: restartAfterCrash relaunch ok (onGatewayLaunch)
    crashed --> crash_loop: 3 crashes in 300s window (watchdog.js 1080)
    crash_loop --> running: repair ok forces lifecycle running + health unknown (643-644), or later healthy probe (728, 737-738)
    crash_loop --> crash_loop: repair failed, attempts capped at 2 then paused
    configuration_error --> running: onGatewayLaunch clears the latch (watchdog.js 1143)
    configuration_error --> restarting: openclaw.json mtime changed — auto-retry, one relaunch per distinct edit (v0.9.43, issue 21 bug 9)
    configuration_error --> restarting: forward recovery — pin cannot boot, marker written for the blocklisted newer build that owns the migrated state (v0.9.43, issue 21 bug 10, one-shot)
    restarting --> running: onGatewayLaunch or healthy probe
    running --> stopped: stop()
    restarting --> stopped: stop()
    crashed --> stopped: stop()
    crash_loop --> stopped: stop()
    configuration_error --> stopped: stop()
```

Current code (v0.9.39): the exit-78 branch consults the **gateway startup medic** (`gateway-medic.js`, default on via `updates.openclaw.medic.enabled`) after the rollback-eligibility check and before the incident settles. The watchdog enters `configuration_error`, then runs the medic under the gateway lifecycle lock (at most 2 attempts per incident, 5 runs per rolling hour across incidents); a successful repair transitions `configuration_error → restarting` and relaunches, and only when the medic is disabled, rate-limited, lock-contended, or out of remedies does the restart-paused latch notification fire. The diagram above predates the medic and shows only the direct latch path.

Current code (v0.9.43, issue #21): two more ways out of `configuration_error`. (1) **Auto-retry on config change** — every latch site records openclaw.json's mtime (`latchConfigError`); the latched health tick no longer bails blind but watches for a distinct new mtime (operator edit, medic fix, boot restore) and re-arms exactly one relaunch per edit (`maybeRetryAfterConfigChange`); another exit 78 re-latches with the new baseline, so it can never loop. A reconciler gateway hold (`state.gatewayHold`, issue #20) outranks the auto-retry: while held, config edits route through the reconcile-retry flow (which validates before launching) instead of a blind relaunch. (2) **Forward recovery** — when the PIN itself exits 78 (rollback-ineligible) and a NEWER blocklisted build with a local overlay exists whose blocklist reason implies it owns the migrated state (`config_error`/`config_migration_failed`), the ladder's last resort before the latch asks the channel layer to move FORWARD to it (`requestForwardRecovery`, one-shot via the persisted `forwardRecovery.attemptedId`; a second pin failure sets `noBootableVersion` and latches for good). The gateway card in `config_error` also surfaces the Repair action directly. Kill switches: `OPENCLAW_MIGRATION_GATE=off`, `OPENCLAW_FORWARD_RECOVERY=off`.

Health axis setters:

| health | set by |
|---|---|
| `unknown` | every launch/restart transition; repair success before verify |
| `healthy` | successful `/health` probe (`watchdog.js:737`) — also forces `lifecycle=running`, clears crash window |
| `degraded` | failed probe past 30s startup grace and 3-strike startup threshold (`watchdog.js:857`); starts the degraded retry loop (5s → 10s → 20s → 30s cap; counter survives green-`/health`-but-failing-`/readyz` ticks) |
| `unhealthy` | crash/config-error exits; failed repair |

Defects to carry into M2 (all current code):

- **`onExpectedRestart()` is dead code** (`watchdog.js:1155-1165`). Nothing calls it; manual restarts never open the expected-restart suppression window, so probes during a restart read as real failures.
- **15s expected window vs 120s ready budget.** `kExpectedRestartWindowMs = 15s` (`watchdog.js:13`) but `waitForGatewayReady` budgets 120s (`gateway.js:43`). Even where the window *is* opened (expected exit path), it expires 8× before the restart budget, producing false `degraded` mid-restart — which can trip the channel-rollback hook (`watchdog.js:870-897`, 10-min degraded rollback).
- **Detached-supervision blind spot.** `runGatewayRestartCmd` discards the child on success (`gatewayChild = null`, `gateway.js:348`). After the first manual restart the watchdog owns no process: no exit events, so `crashed`/`crash_loop`/`configuration_error` transitions are unreachable until the next managed launch; `gatewayPid` is lost and uptime goes stale. *Closed in v0.9.70:* the ready branch now adopts a still-alive supervisor as the managed child — see the §9 update.
- **Probe skips.** `runHealthCheck` returns immediately while the config-error latch is set (`watchdog.js:701`) and while `operationInProgress` unless explicitly allowed (`:708`) — the exact moments the UI most needs fresh truth.

---

## 3. Target model — orthogonal axes, derived headline

Four independent axes; the headline is a pure derivation, never stored as opinion:

| axis | values | fed by |
|---|---|---|
| availability | `up` / `degraded` / `down` | shared TCP probe + `/health` probe results, each with `observedAt` |
| operation-in-flight | `none` / `restarting` / `repairing` | gateway-lifecycle mutex lease + operation record |
| supervision | `managed` / `adopted` / `detached` | whether AlphaClaw owns a live child process (`managed`), discovered the serving identity of a gateway it did not launch (`adopted`, v0.9.75 — the watchdog's `supervisionMode`, §9), or neither (`detached`) |
| restart-required | `reasons[]` (coded) | unified restart-required store |

`GatewayState` enum (the derived headline): `not_onboarded | booting | starting | running | degraded | flapping | safe_mode | config_error | down | unknown`. Operations render as a badge/progress card alongside the headline, not as a fifth availability value. Restart-required renders as a banner, never a headline.

```mermaid
stateDiagram-v2
    [*] --> not_onboarded
    not_onboarded --> booting: onboarded
    booting --> starting: gateway launched
    starting --> running: /health ok
    starting --> config_error: exit 78 (evidence shown)
    starting --> down: ready budget exhausted (evidence shown)
    running --> degraded: health probe failing (reason shown)
    running --> degraded: /readyz natively not ready — ready false or failing components (readiness variant — the eventLoop diagnostic never does this)
    degraded --> running: newest completed probe healthy and /readyz ready
    degraded --> degraded: /readyz unreadable while not ready — recovery held for the ready budget
    running --> running: /readyz starting or draining — transitional, no incident, bounded by the ready budget
    running --> flapping: crashed but back up (count/window shown)
    flapping --> running: crash window expires clean
    flapping --> down: threshold hit — auto-restart paused
    running --> safe_mode: /readyz reports suppressed channels
    safe_mode --> running: Resume channels
    running --> restarting: user restart (streamed operation)
    restarting --> starting: relaunch step
    down --> repairing: Repair (streamed operation)
    repairing --> starting: relaunch
    config_error --> restarting: config fixed → retry
```

---

## 4. Deterministic precedence table

The reducer evaluates rows in order; the first true predicate wins. Every input carries `observedAt`. Constants reference `constants.js` names (M2 adds the `kState*` ones).

| # | state | predicate (all prior rows false) |
|---|---|---|
| 1 | `not_onboarded` | onboarding marker absent (`isOnboarded()` false, `gateway.js:209`). Local file read — never stale. |
| 2 | `booting` | `bootPhase !== "ready"` — the boot sequence holds the lifecycle mutex. `bootPhase === "failed"` → `booting(failed)` variant with the captured boot error as reason. |
| 3 | `unknown` (stale) | newest `observedAt` across {tcp, health, operation} older than `kGatewayStateStaleMs` (15s), or the snapshot compute error counter indicates consecutive failures. Independently, the UI marks a snapshot last-known when `snapshotStale` is true or its observation ages past 15s: a gray indicator, “Last known —” before the state label, “Status updates unavailable.” and an observation-age stamp. There is no additional 30s freshness grace. |
| 4 | `config_error` | config-error latch set: last observed gateway exit code == 78 (`kOpenclawConfigErrorExitCode`) and not since cleared by a successful launch or config-fix retry. Current code (v0.9.39): the startup medic (default on) runs first under the lifecycle lock and may clear the latch itself by repairing openclaw.json and relaunching (`runConfigMedic`, watchdog.js); `config_error` settles only after the medic is disabled, rate-limited, or exhausted (2 attempts/incident). Detached mode: latch only from evidence (stderr tail), labeled estimated. |
| 5 | `down` | `tcp.up === false` AND no active operation lease AND no relaunch pending — i.e. auto-restart paused (crash-loop threshold hit: `crashCountInWindow >= kWatchdogCrashLoopThreshold` (3)), repair attempts exhausted (`>= kWatchdogMaxRepairAttempts` (2) — **enforced from v0.9.77 (TODOS F015): `runRepair` books `repair/<source>/skipped {reason: "repair_attempts_exhausted"}` for automatic sources past the cap while `restartAfterCrash`'s backoff relaunches continue; the counter resets only on a verified replacement**), the **scoped auto-repair pause** (`watchdog.autoRepairPaused`, #76 B1.3 — a corroborated version-family crash whose structural repair failed, or a relaunched child that died inside its launch window twice with the same fingerprint; nothing relaunches until an operator resumes it, the installed build changes or the gateway passes the 120 s health hold), or the last launch terminal-failed its ready budget. Reason carries last evidence + since; the pause and the exhausted budget each have their own reason copy (`kAutoRepairPauseCopy` / `kRepairAttemptsExhaustedCopy`, `gateway-state.js`). |
| 6 | operation-in-flight (badge) | active lifecycle-mutex lease with a live operation record. Headline while the lease is held: `starting` when the current step is `launching`/`waiting_ready` and elapsed < ready budget; otherwise the operation kind labels the badge (`restarting` / `repairing`) over the last settled headline. Transient `tcp.down` during a leased operation is expected and does **not** fall to row 5. |
| 7 | `flapping` | `tcp.up === true` AND `1 <= crashCountInWindow < kWatchdogCrashLoopThreshold` (3) within `kWatchdogCrashLoopWindowMs` (300s). At the threshold auto-restart pauses and row 5 takes over. Detached mode: crash count is probe-inferred (§9) and labeled estimated. |
| 8 | `degraded` | `tcp.up === true` AND (last `/health` probe failed or reported not-ok, OR `/health` green while `/readyz` NATIVELY reports not ready — `ready: false` or failing components — the `degraded (readiness)` variant, §5; **#87:** the body's `eventLoop` diagnostic is telemetry (`event_loop_pressure` rows, `eventLoopDegraded`) and never takes this row, a `starting` / `draining` body is transitional and stays row 10 inside the ready budget (`kGatewayRestartReadyTimeoutMs`), and a transport error on `/readyz` while this generation's last consumed `/readyz` said not ready (the open `readinessDegradedKey` episode, or the transitional clock `readinessTransitionalSinceMs` — both survive a liveness flap) HOLDS this row instead of assuming recovery, bounded by the same budget (a transitional hold keeps health healthy and the 5 s cadence instead); a verdict is written only by the newest COMPLETED probe). **Gate (v0.9.75):** while `health === "unknown"` (startup) the 3-strike `kWatchdogStartupFailureThreshold` applies past the 30s `kHealthStartupGraceMs` grace; in steady state the FIRST failed probe sets `degraded` and starts the 5s→30s degraded-retry ladder, and auto-repair (`doctor --fix` → verified replacement) fires only after `kWatchdogDegradedRepairThreshold` (default 3, `WATCHDOG_DEGRADED_REPAIR_THRESHOLD`, clamped 1–20, deployment env only) CONSECUTIVE liveness failures — the ladder's own `degraded_retry` ticks may escalate, so a sustained outage reaches repair ~15s after the first miss, while one transient timeout books `repair/<source>/skipped {reason: "awaiting_sustained_failure"}` and nothing else. Readiness-only degradation never counts toward repair (upstream's `/readyz` is advisory; escalation policy is a TODOS item). A proven-dead serving pid (`pidAlive` false or `/proc` start ticks changed) skips Doctor entirely and relaunches under the crash-restart discipline (`crash/probe_death`). Reason = probe error (or `readinessReason`) + `observedAt`. |
| 9 | `safe_mode` | `tcp.up === true` AND health ok AND `/readyz` reports suppressed channels. Reason = suppressed channel names. |
| 10 | `running` | `tcp.up === true` AND health ∈ {healthy, unknown-within-startup-grace} AND none of the above. |

Binding rules: at most one primary action per state (§6); `restart-required.reasons[]` renders as a banner regardless of headline. **Repair and Restart are always usable inspection entry points**, including setup, booting, loading, stale status and operation rendering. They open one inline options region; they never directly authorize mutation or queue an intent. Freshness wins over active operation/relaunch, then setup, intentional Stop/pause, and base-state execution. The server's `projectGatewayRecovery` projects this disposition; every execution is independently admitted under the lifecycle lease.

An existing restart may be observed/attached to its operation id. Unrelated work returns not-started with its actual operation rather than promising a later restart or Doctor run. Check again (`GET /api/diagnose`) is observation only. Stop remains sticky during observation and invalidates earlier confirmations. An auto-repair pause is lifted only by its own rules (installed version change, the 120 s health hold, one `force: true` repair) — inspecting it never resumes anything.

---

## 5. State × UI matrix

**This table is the single source for UI labels, glossary popovers, AND notification copy.** Notifications draw from the same public-label map — no raw `crash_loop` in alerts.

One client-side exception (v0.10.177): while a just-finished restart's success line shows (at most 8 s), the Gateway card renders a server `starting` frame as Running in two cases only. One is a frame that still carries that restart's own lifecycle lock (the lock `startedAt` the browser recorded while the restart ran). The other is a lock-free frame with a serving pid and no pending replacement, which is waiting only on the watchdog's first health check. Every other frame renders as the server sends it (`reconcileFinishedRestart` in `lib/public/js/components/gateway.js`).

| enum | UI label | dot | reason copy template | actions (primary first) |
|---|---|---|---|---|
| (no data yet) | "Connecting to AlphaClaw…" | gray | client-owned, only pre-first-frame | Repair · Restart → connection/setup guidance; inspect only |
| not_onboarded | Not set up yet | gray | — | Repair · Restart → existing setup; **Set up** |
| booting | the boot kind headline while the boot timeline is live ("Upgrading OpenClaw" / "Updating AlphaClaw" / "AlphaClaw is restarting", v0.10.8); "AlphaClaw starting" otherwise | cyan pulse | the current boot stage ("Preparing." / "Upgrading OpenClaw data." / "Starting the gateway."); "Getting AlphaClaw ready." without a timeline. No fixed duration claim: the boot card below shows elapsed time, and "Usually about X" only after three successful boots of the same kind reached verified readiness (`boot-history.json`) | Repair · Restart → current boot progress; no queued intent |
| booting(failed) | Startup failed | red | error summary | Repair · Restart · View logs |
| starting | Starting (the boot kind headline while the boot timeline is live and no user operation badge is set) | cyan pulse | during a boot: the current stage ("Starting the gateway."); otherwise the relaunch evidence. No fixed duration claim (v0.10.8 removed "usually under 30s"); elapsed time and the learned estimate live in the boot card — no fake progress | Repair · Restart → observe active relaunch; otherwise fresh confirmation · View logs |
| running | Running | green steady | "up 3h 12m" | Repair · **Restart** |
| degraded | Running with issues | yellow steady | last probe error + observedAt | Repair · Restart · View logs |
| degraded (readiness) | Running with issues | yellow steady | "The port answers and /health is green, but readiness checks are failing (<components>)." — `readiness: "not_ready"`, `readinessReason` = failing component names (or `ready:false`, or `"<status> did not complete within Ns"` once a transitional phase outlived the ready budget), `degradedReason: "readiness_failing"`; one verbose "🟡 Gateway is up but not ready — <components>" notice per incident (`gateway_readiness` incident when none is open); no recovery notice, no incident close, no `onHealthy` until `/readyz` is green again. **#87:** only OpenClaw's NATIVE verdict (`ready: false` / failing components) takes this row — `eventLoop.degraded` never does; `readinessProbe: "ok"` and `readinessStatus` say how the last `/readyz` read went and what the body said; while a later `/readyz` cannot be read (`readinessProbe: unavailable \| timeout \| malformed`) the row is HELD — no recovery, deduped `health_check/ok {readinessPending, readinessProbe}` rows, the retry ladder keeps probing — until the ready budget fails it open (`readiness_probe_error {recoveryAssumed: true}`); the detached Doctor's structured finding, when one exists, rides as ONE `readiness_advisory` row ("doctor: <checkId> (<severity>)"), evidence never trigger. The Watchdog tab's gateway-health card keys on this verdict (`classifyReadinessCard`, #87 G5): DEGRADED only for `readiness: not_ready` (component rows, or one generic signal from `readinessReason`) or a legacy status without the field; `ready` / `unknown` render a retained `readyzFailing[]` as a neutral "Reported by /readyz (telemetry)" list ("OpenClaw reports it ready" / "readiness unverified (<probe>)"); the transitional row below renders no readiness card. A dedicated `alive_not_ready` phase/label is a TODOS follow-up | Repair · Restart · View logs |
| running (transitional readiness, #87) | Running | green steady | "Up — channels still starting." / "Up — draining." (while the boot timeline is live the reason is the stage instead — "Connecting channels." — and the headline stays Running; one rule, `applyBootOverlay` in `gateway-state.js`, v0.10.8) — `/readyz` consumed a `starting` / `draining` body inside the ready budget: `readiness: "not_ready"`, `readinessStatus: starting \| draining`, `readinessReason` = the status; NOT an incident, NOT degraded (no `degradedReason`, no notice, no `onUnhealthy`/`onHealthy`, a pending replacement is not certified); deduped `health_check/ok {readinessPending, readinessStatus}` rows ("up, still starting" / "up, draining"); a 5 s cadence keeps probing (the bootstrap loop's tick, or outside it one single-shot `readiness_recheck` probe re-armed by every transitional observation). Past `kGatewayRestartReadyTimeoutMs` (`readinessTransitionalExpired`) the same observation becomes the `degraded (readiness)` row above. The clock is generation-local: a liveness flap resets the axis (`readiness: unknown`) but never restarts the budget, and a `/readyz` transport error right after the flap still holds with this row's flavour (#87 F1). An explicit `ready: true` beside a `starting` / `draining` status is NOT this row — it is ready, the status is telemetry (#87 F5) | Repair · **Restart** |
| flapping | Unstable | red steady | "3 restarts detected in 5 min — up 40s" (+detail: "estimated — gateway runs outside AlphaClaw's supervision" when probe-inferred) | **Repair** · Restart · View logs |
| safe_mode | Channels paused | yellow steady | suppressed channel names | Repair · Restart · **Resume channels** |
| config_error | Configuration error | red steady | first redacted stderr lines | **Repair** · Restart · View logs |
| down | Down | red steady | reason + last evidence + since | Repair · **Restart** · View logs |
| unknown | Status unavailable | gray hollow | current state cannot be confirmed | Repair · Restart · **Refresh** · View logs |
| stale snapshot or observation older than 15s | Last known — (last state label) | gray | “Status updates unavailable.” plus “as of” observation stamp; elapsed state time freezes at that observation | Repair · Restart → last-known evidence and connection guidance; no cached mutation |

### Dot / motion

| treatment | rule |
|---|---|
| pulse | **operation in progress only**: booting, starting, restarting, repairing |
| green steady | running — a healthy system doesn't animate |
| steady (yellow/red) | all settled states: degraded, flapping, safe_mode, config_error, down |
| gray | unavailable (`unknown`) or last-known evidence from a stale snapshot |

One shared status-icon treatment (icon + text + color); error states carry an icon, never color alone. One global `prefers-reduced-motion` block covers all pulse keyframes.

### Glossary source table (one-liners for popovers + notifications)

| state | meaning (one line) | typical fix |
|---|---|---|
| Not set up yet | AlphaClaw hasn't completed onboarding | Run Set up |
| AlphaClaw starting | The AlphaClaw server itself is still booting | Wait; Retry if it fails |
| Starting | The gateway was launched and hasn't answered a health check yet | Wait up to 2 min; View logs; Restart if it stalls |
| Running | Port open and last health check passed | — |
| Running with issues | Port open but the health check is failing — or `/health` is green while `/readyz` reports failing components ("up but not ready") | View logs; Restart if it persists (repair auto-fires only after 3 consecutive liveness failures; readiness alone never triggers it) |
| Unstable | The gateway keeps crashing and being brought back | Repair; Restart relaunches without diagnosis |
| Channels paused | Gateway healthy but some channels are suppressed (safe mode) | Resume channels (Restart relaunches but does not resume them — OpenClaw's crash-loop breaker re-applies the suppression at startup) |
| Configuration error | The gateway refused to start because its config is invalid (exit 78) | View config error, fix the file, Retry |
| Down | The gateway is not running and automatic recovery has stopped | Retry; Repair |
| Status unavailable | AlphaClaw can't currently confirm gateway state | Refresh; check that AlphaClaw itself is reachable; Restart is still available |

---

## 6. `actions[]` API contract

Each status frame's `state.actions[]` entry retains `id`, `label`, `kind`, and `description`. Repair and Restart additionally carry:

```
{ disposition: "execute" | "inspect" | "attach" | "blocked",
  resolution: "setup" | "operation" | "diagnose" | null,
  reasonCode, reason, nextAction: { id, label, description } | null,
  additionalReasons, operationId, stopped, paused }
```

- At most one `kind:"primary"` per state. Both outer controls stay enabled; loading/disabled flags belong only to a separate execution confirmation.
- `execute` means an execution confirmation can be offered, not that the server must accept it. `inspect` and `attach` expose explanation, safe destinations or existing progress without mutation. These presentation fields grant no authority.
- `reasonCode` is one of `status_unavailable` (→ `diagnose`), `operation_in_progress` (→ `operation`, disposition `attach`), `not_onboarded` (→ `setup`), `stopped` or `auto_repair_paused` (inspect-only, no resolution), else `null` (execute). `additionalReasons` lists a stop or pause that is not the primary reason.
- `getGatewayRecoveryAction(reason)` (`gateway-state.js`) is the one source of the next-action copy. Direct restart/repair refusals retain their route-specific `code`, `hint` and string `nextActions`; they do not return this descriptor. The UI shows the refusal and refreshes status to obtain the current projection; current diagnose findings never imply service readiness.
- Opening options focuses their heading; Escape/Close returns to the initiating control. Stream updates preserve reading focus and invalidate a stale confirmation without replay. Initial and old-server frames retain both controls but allow observation only.
- Explicit admission refusal means not started. Restart's fast 409 and HTTP 200 `ok:false`/`skipped` are surfaced as refusals; Repair's HTTP status alone cannot prove Doctor did not run before a relaunch refusal, so without explicit `notStarted:true` it says repair did not complete and preserves the possibility of configuration changes. A lost/unusable response means outcome unknown until existing operation/status reconciliation, never automatic POST replay. An accepted operation is not recovery until readiness succeeds.

---

## 7. Attach-vs-409 matrix — gateway lifecycle lock

One mutex serializes every gateway-mutating path. Lease deadline = operation-record expiry, force-released at `kGatewayLifecycleLeaseMs` (10 min, `constants.js`; restart-class holds pass their own `leaseMs` from the shared `kGatewayRestartOperationBudgetMs`; the repair hold is leased at the Doctor ceiling PLUS the restart budget so a 10-minute `doctor --fix` followed by a cold restart never outlives it). Force-release is an **ownership query, not a process-tree kill**: the `release` function returned by `acquire()`/`tryAcquire()` carries `holdId`, `isValid()` (still the owner), `isExpired()` (the lease timer fired), `kind` and `startedAt`; a holder re-checks `isValid()` after every `await` and before every spawn (`requestGatewayLaunch({ shouldAbort })`, `runGatewayColdStart({ shouldAbort })`) and, once expired, books `skipped {reason: "lease_expired"}` without touching lifecycle — the work already underway is not cancelled (AbortSignal into the Doctor runner is the recorded TODOS item). Stale locks recovered at boot (records closed as "interrupted restart"). No cancellation or priorities in v1 — one operation at a time.

| requester | when idle | when another op active |
|---|---|---|
| User restart confirmation | fresh admission + try-acquire (new restart op) | active restart → **attach-to-existing** (existing operationId); all unrelated work → **not started**, observe actual operation; no queued restart |
| User repair confirmation | fresh admission + try-acquire | **not started**, observe current repair/restart/boot; no queued Doctor run |
| WhatsApp login restart | acquire-queue | active restart/repair/boot → **attach-to-existing** |
| Watchdog auto-restart timer | try-acquire (succeeds) | **try-acquire-skip** — logs an "operation in progress" watchdog event; a background loop never parks on a lock |
| Watchdog auto-repair timer | try-acquire (succeeds) | **try-acquire-skip** (logged) |
| Boot sequence | acquires and **holds the lock for the whole boot** (no boot-vs-API races) | n/a — boot runs first; it reconciles/closes any stale lease from a previous process |

Conflict UX: Repair and Restart remain usable inspection controls while progress is shown. Only a confirmed attachment says attached; unrelated-operation refusal says not started and names a safe next step. Completing an operation never executes an earlier click.

---

## 8. Restart sequence (v0.10.0: one stop ladder, one launch, one proof)

> **History.** Until v0.9.99 the cold restart was `openclaw gateway stop` (15 s
> port wait) → `openclaw gateway --force` → TCP "ready" → a pid-diff incumbent
> verdict (`incumbent_gateway_still_running`). Against OpenClaw 2026.9.8 on an
> AlphaClaw box both CLI verbs are dead (`stop --force` is refused under
> `OPENCLAW_SUPERVISOR_MODE=external`; `gateway --force` exits 78 "another
> gateway owns this state directory" while the old gateway is still draining,
> which under the 330 s stop policy can be minutes), and the managed child was
> never the gateway (it is the compile-cache launcher; the worker is its
> child), so a SIGKILL of the child handle orphaned the worker on the port. The
> ladder below replaced all of it (plan + two independent reviews, 2026-10-07).

`POST /api/gateway/restart?async=1` → `202 { operationId }` streamed over
`/api/operations/:id/events` (replay on reconnect); the blocking form still
awaits. Internal `restartGateway()` promise contract unchanged: a RESOLVED value
means a new gateway is up and ready; every other outcome THROWS.

```mermaid
flowchart TD
  P[restart requested<br/>manual / env / channels / team / watchdog replace / memory mitigation] --> PREP["prepare ONCE, gateway still serving:<br/>prelaunch hook"]
  PREP --> ID["resolveGatewayIdentity<br/>managed tree → serving tree (/proc) → port listener<br/>pids + start ticks + listener inode + pgid"]
  ID -->|nothing on the port| L
  ID -->|foreign / ambiguous listener| REF["GatewayStopError stop_refused<br/>(nothing signalled)"]
  ID --> MARK[mark the exit EXPECTED]
  MARK --> ASK["1. ask: openclaw gateway restart --wait 30000ms<br/>admission closes, turn compacts, drain ≤ 30 s, exit 0 + handoff row<br/>(skipped + logged: caller_disabled / already_signalled / no_worker / no_respawn_pinned / no_budget / no_lsof)"]
  ASK -->|every pid gone| GONE
  ASK -->|alive / CLI refused| TERM["2. SIGTERM the process group (10 s)<br/>start ticks re-read before every signal"]
  TERM -->|gone| GONE
  TERM -->|alive| KILL["3. SIGKILL the group (5 s)"]
  KILL -->|gone| GONE["old gateway gone: every resolved pid exited"]
  KILL -->|alive or unknown| SF["GatewayStopError stop_failed<br/>+ stopEvidence → watchdog.noteRestartFailure"]
  GONE -->|stranger now listens| LF1["launch_failed"]
  GONE --> L["requestGatewayLaunch({ prepared, deferAutotuneStamp })<br/>spawn `openclaw gateway run` detached, generation++"]
  L --> RZ{"/readyz 200 (gateway-readiness.js)<br/>inside kGatewayRestartReadyTimeoutMs?<br/>starting / draining / refused keep waiting;<br/>the state-ownership wait line → step lock_wait"}
  RZ -->|child exited| LF2["launch_failed (stderr tail)"]
  RZ -->|budget| RT["ready_timeout (child left to the watchdog's readiness ladder)"]
  RZ -->|ready, listener ∈ new child's tree| OK["stamp autotune, resolve worker pid,<br/>notifyGatewayLaunch, { ok, durationMs, downtimeMs, how }"]
  RZ -->|ready from a listener outside the tree| LF3["launch_failed"]
```

Streamed steps (`{ name, label, status, at, budgetMs?, detail? }`):
`stopping`
(`running` with `detail.phase ∈ asking | terminating | forcing` and
`graceSeconds`; `done` with `detail.how ∈ graceful | sigterm | sigkill | none`),
`launching`, `waiting_ready` (`budgetMs`; `detail.phase: lock_wait`), `ready`.
The failure event is `{ code, error, hint, budgetMs?, how? }` with `code ∈
stop_refused | stop_failed | launch_failed | ready_timeout | aborted |
restart_failed` and `error` the user sentence (`routes/system.js`
`kRestartFailureCopy`); the technical summary + redacted tail stay on the
record (`errorSummary`, `evidence`) behind View logs. The record persists
`code`, `hint`, `how`, `budgetMs` and `phaseAt{step: epochMs}` so a reload
renders the same line and timer. `durationMs` = prepare → ready;
`downtimeMs` = stop initiated → ready.

**v0.10.1 (bug #137).** Liveness is a verdict, never `kill(pid, 0)`:
`resolveProcessVerdict` → `gone` (no `/proc` entry, or state `Z`/`X` with no
live thread), `alive`, or `unknown` (`/proc` unreadable); `unknown` never
counts as gone and is never signalled per pid, and a ladder that ends with only
`unknown` verdicts reports `stop_failed` as *unverified*. The ask runs only
when it can work — preflight order `caller_disabled` (`ALPHACLAW_GATEWAY_STOP_ASK=0`,
shutdown/replace; `already_signalled` when a shutdown had already sent the
managed gateway SIGTERM) → `no_worker` → `no_respawn_pinned` → `no_budget` →
`no_lsof` — and the skip is one logged line with its fix; OpenClaw's restart
CLI needs `lsof`, so the ask's PATH (only the ask's) gets `lib/server/lsof-shim`
when the real binary is missing. Before signalling, the ladder inventories the
process group (`gateway | helper | other` by argv), signals the whole group as
before, and returns `{ how, identity, evidence }`; `stopEvidence` (identity,
observed exits, still-running non-OpenClaw processes, survivors with verdicts)
is bounded structurally (8 samples per list + `omitted`) on the record,
rendered to admin sessions only. A failed restart hands the watchdog one
`noteRestartFailure({ operationId, code, phase, signalled, gatewayDown })` from
the route's `finally` after the lifecycle lock is released; the reply's
admission becomes the card's recovery clause (`recovery` stream event, before
the terminal `error`), and the watchdog's bounded recheck (0/5/15/30/60 s,
repair allowed, sustained-failure gate bypassed while the note stands) owns the
recovery. The restart operation never runs Doctor itself.

**v0.10.2 (bug #137 PR 2).** Recovery after a failed restart is attributed,
never guessed: the watchdog's note clears at the identity-clear green probe
with `recoveredBy ∈ watchdog_repair | restart_child | unknown` and calls
`onRestartFailureRecovered`; `restart-required-state.markRecovered` stamps the
closed record (`recovered { by, at, launchedAt, changesLive }`) and clears only
attributable, pre-launch snapshot reasons. While a fresh failed restart stands
unrecovered (≤ 15 min) the legacy down→up heuristic is held. The record also
keeps the streamed step `timeline` (≤ 32 + `timelineOmitted`; admin-only).
**v0.10.409:** `watchdog_repair` forwards the managed child's spawn timestamp
(`launchedAt`, falling back to the current managed launch's `startedAt` only
when absent or invalid, rather than listening time) and requires a live
`managed` generation with a valid positive finite numeric `launchedAt` both in
`watchdog.js` and in `markRecovered` (failing closed to `unknown` /
`changesLive: false` when the child exited, was replaced by an adopted or
detached process, or lacks a valid `launchedAt`, omitting `launchedAt` from
`record.recovered`); untransferred `ready_timeout` (`restart_child`)
attribution likewise invalidates to `unknown` if the timed-out child exits or
an adopted or detached gateway takes over.

**v0.10.85 (ALPH-27).** A managed launch that reaches `/readyz` ready applied
every restart-required reason recorded before its spawn: `gateway run`
reads the config and env as they are at spawn. Managed launch notices carry
`launchedAt` (the spawn time); `restart-required-launch-clear.js` waits for that
generation to answer ready while `isManagedLaunchCurrent(generation)` holds
(child live, no listener outside its tree), then
`restart-required-state.markAppliedByLaunch` clears the reasons whose
`addedAt < launchedAt` and records `by ∈ boot_launch | gateway_launch` (the
first gateway this AlphaClaw process brought to ready, or a later one) in one
`restart_required`/`cleared` watchdog event. This is the clear a fresh process
needs: boot reloads the persisted reasons, and the down→up heuristic only sees
a launch a client happened to poll through. Adopted and detached gateways carry
no spawn time and clear nothing; a running restart stays with
`completeRestart` and a fresh failed one of this process (same `bootId`) with
`markRecovered`.

Interruption policy is one policy for every trigger: ask → term → kill. The
automated triggers (`replace`, memory mitigation) already target an unhealthy
or about-to-OOM gateway. Shutdown (`stopGatewayForShutdown`) runs the ladder
by the shutdown budget's deadline (`ALPHACLAW_SHUTDOWN_GRACE_SECONDS`, default
25 s, minus a 3 s tail reserve). A gateway this process spawned and has not
reaped gets SIGTERM on its own process group first (`first=true` in the log),
before the `/proc` identity scan, and the ladder only waits for it
(`already_signalled`). Any other gateway is identified first, then gets an ask
sized to the time left, then SIGKILL at the deadline; the ask's overhead grows by 6 s when the gateway's tree holds
an owned child (`service-child-group-anchor.js`, a stdio MCP server), which
OpenClaw closes only after the drain; a SIGTERM-only ladder when no drain fits;
`killManagedGatewayChildNow` SIGKILLs the managed group synchronously for the
second-signal path.

## 9. Supervision modes — detection documentation

> **2026-10-07 update (v0.10.0).** The supervisor-adoption shape is gone with
> `gateway --force`: every managed child is a `gateway run` spawn, and under
> AlphaClaw's `NODE_COMPILE_CACHE` that child is OpenClaw's compile-cache
> launcher with the gateway worker as ITS child (verified against 2026.9.8:
> `child pid 118149; LISTENER pid = 118168`). `requestGatewayLaunch` resolves
> the worker from `/proc` once the gateway listens (the listener inside the
> child's tree, `gateway-identity.js`) and carries it as `servingPid` /
> `workerPid`; the launcher relays the worker's exit code, so an EXPECTED exit
> with code 1 (the worker hit its own drain deadline) stays a managed stop
> (`supervisor: true` in the exit payload means "launcher shape", not
> "adopted"). The pinned launcher's own SIGKILL backstop for a foreground
> `gateway run` is ~328 s (`gateway-shutdown-budget.mjs`), not the 2 s older
> notes describe — which is why the stop ladder signals the process GROUP
> (`detached: true` spawn) and never the child handle alone. An expected late
> exit of a pid that is no longer `state.gatewayPid` is recorded
> `stalePredecessor: true` and never rewrites the live lifecycle. The right
> column applies to a gateway AlphaClaw neither spawned nor could identify.
> Known gap: behind the launcher a kernel-OOM SIGKILL of the worker surfaces as
> launcher exit 1, so the 137/SIGKILL OOM classifier does not fire (TODOS.md).

| signal | managed child (AlphaClaw spawned it, incl. an adopted cold-restart supervisor) | detached mode (supervisor already exited by ready — daemonizing builds; the post-manual-restart default before v0.9.70) |
|---|---|---|
| gateway death | **exit-based**: child `exit` event, immediate | **poll-based**: 10s always-on TCP watcher (M2.3) |
| exit codes / EX_CONFIG latch | exit-based, reliable (`onGatewayExit`, code 78 latch) | unavailable — inferred from log/stderr tail evidence only |
| crash-loop counting | exit-based (`crashTimestamps`, 3-in-300s) | **probe-inferred**: TCP down→up cycles counted as estimated crashes |
| health (wedged-but-TCP-up) | `/health` probe: 30s cadence while ≥1 SSE client connected, 120s baseline otherwise (env-tunable backstop); immediate debounced re-probes on TCP up/down transitions, on `waitForGatewayReady` success, and at every operation end (`allowDuringOperation: true, allowAutoRepair: false` — operation-end probes are resync-only: letting them start another repair would chain repair → probe → repair with no timer gap while the gateway is down; the mid-operation skip at `watchdog.js:708` stays); degraded retries back off 5s→30s (env-tunable initial/cap, deployment-env only) and suppress the 30s connected cadence while the loop is armed or in flight | same probe cadence — probes are the only signal |
| pid / uptime | child pid (`gatewayPid` = launcher/root, `servingPid` = worker resolved from /proc); uptime from launch | **implemented (v0.9.75):** boot around an already-running gateway discovers the serving identity (`resolveServingIdentity()` — the tree root whose cmdline matches the serving-only pattern `gateway run` / `gateway --force` / `openclaw-gateway`, its worker, and the root's `/proc/<pid>/stat` start ticks) and the watchdog stores it as `servingPid` / `servingRootPid` / `servingStartTicks` with `supervisionMode: "adopted"`; `gatewayPid` stays `null` (it remains the "AlphaClaw spawned it" signal). Only a root that runs on this AlphaClaw's data folder is a candidate (`usesStateDir`, v0.10.457); another install's gateway is never watched, restarted or stopped. Zero or more than one candidate root → identity `null`, `supervisionMode: "detached"` (today's behaviour). Uptime resets on observed launch |
| identity fence | launch payloads carry `generation` (module counter, `++` at every spawn), `rootPid`, `supervision`, and `startTicks`; a payload with a lower generation than the serving one is ignored, and an equal `(supervisionMode, generation, rootPid)` with matching or unset `startTicks` is idempotent (may backfill the worker pid, `startTicks`, `gatewayPid`, and managed launch timestamps; a mode transition such as `adopted → managed` or a recycled PID with different `startTicks` is not idempotent, including on pending-replacement snapshot takeover); an exit with a lower generation is `stalePredecessor` and never re-arms the crash window | the memory tick re-reads the root's start ticks before every sample — a mismatch is pid reuse: `no_gateway`, identity cleared, one `serving_identity_lost` row; exit events are unavailable, so the fence is start-ticks only |

`supervision` in the reducer output is three-valued from v0.9.75: `managed` (live child handle), `adopted` (`supervisionMode === "adopted"` — identity discovered, health and memory monitored, exit events unavailable) and `detached` (no handle, no identity). The "estimated" detail fires for adopted AND detached.

**Evidence honesty:** probe-inferred counts and attributions carry the label "estimated — gateway runs outside AlphaClaw's supervision" as a **detail line, never the headline**. Exit-code claims appear only for managed children.

### Repair contract (v0.9.75)

One relaunch primitive, `runVerifiedRelaunch({ source, correlationId, hold, intent })` in `watchdog.js`, serves every automatic relaunch site (`runRepair`, `restartAfterCrash`, `runConfigMedic`, `maybeRetryAfterConfigChange`, the probe-death fast path, and the Stage 3 structural repair — `watchdog-structural-repair.js`, source `repair/structural`, intent `replace`, run under the ladder's own `structural_repair` lifecycle hold after the exec-approvals rename). It never throws; it maps `gateway.requestGatewayLaunch()` outcomes to verdicts and ledger rows.

| layer | values |
|---|---|
| launch outcome (`gateway.js` `kGatewayLaunchOutcomes`) | `incumbent_present` (port answers, no live handle — identity returned, NO launch handler fired; the watchdog decides), `child_retained` (a live managed child already exists), `launch_requested` (a NEW child was spawned, `generation` stamped, not yet proven serving), `launch_aborted` (prelaunch hook refused, shutdown, or `shouldAbort()` true immediately before spawn → `detail: "lease_expired"`), `launch_failed` (preflight/spawn threw; the error is returned, never thrown) |
| intent (watchdog) | `relaunch_if_absent` (crash restart, config-change retry, medic, probe death): a healthy incumbent whose root is not the pid that just exited is adopted; an unhealthy incumbent is `incumbent_unhealthy` and the degraded ladder owns escalation. `replace` (repair after sustained degradation): the incumbent IS the problem — after Doctor it is **re-probed** first (Doctor may have run for minutes; a gateway that answers healthy now is retained (`child_retained`) or adopted (`incumbent_adopted`) with `recoveredBeforeReplace: true`, and a manual "Run repair" on a healthy gateway is Doctor only), and an incumbent that is still unhealthy is recycled through the verified cold-restart path (`restartGatewayColdStart` → `runGatewayColdStart`, #59 `assessRestartIncumbent`) under the held lock, bracketed by `onExpectedRestart`/`onExpectedRestartSettled`. "Healthy" for that re-probe means every probe of the run answered (a flapping incumbent is replaced, not retained), and the draining corpse of the process that just exited never counts. A relaunch that fails or aborts under `replace` counts as a repair attempt and (automatic sources) sets `awaitingAutoRepairRecovery`, so a wedged incumbent that refuses `gateway stop` is not re-stopped on every failing tick; the ladder lifts that latch itself (`repair/<source>/ok {latchLifted: true, reason: nothing_left_to_replace}`) once the pid it could not stop is gone (pid evidence only — a TCP "port closed" would also hold for a launch that never happened and would turn the lift into a repair per tick), because no recovery can arrive for a dead port. An EXTERNAL incumbent that holds the port or state directory but is not green yet (ownership conflict, `incumbent_unhealthy` with an identified root that is not the corpse) gets a cold-boot grace of `kGatewayRestartReadyTimeoutMs` (`incumbentGraceUntil` in status; one `repair/<source>/skipped {incumbent_startup_grace}` row; a non-forced `runRepair` gate, so crash-loop repairs honour it) before the ladder may replace it — upstream takes the lock before `/health` is green; the grace ends early when the holder pid is gone. `onExpectedRestart` (route restart, memory mitigation, the repair's own cold restart — opened before its pending is armed) supersedes any open pending replacement (`replacement_superseded {supersededBy: expected_restart}`) |
| verdict (`kRestartVerdicts`, `getStatus().lastRepairVerdict`) | `replacement_ready`, `replacement_pending`, `replacement_failed`, `replacement_superseded`, `incumbent_adopted`, `incumbent_unhealthy`, `child_retained`, `launch_aborted`, `launch_failed`, `lease_expired` |
| ledger rows | `restart/<source>/requested {pid, generation, intent, stateDb?: {userVersion, agentUserVersions[]}}` on spawn or cold restart (`stateDb` = the DBs' `PRAGMA user_version` read ONCE at request time through the injected `readStateDbVersions`, #76 A2 — absent when no reader is wired or it failed); `restart/<source>/skipped {reason: incumbent_adopted \| child_retained \| lease_expired \| incumbent_unhealthy}`; `restart/<source>/failed {reason: replacement_not_ready \| replacement_exited \| replacement_superseded \| stop_refused \| stop_failed \| launch_failed \| ready_timeout}` (plus today's `noChildDetails()` / `{error}` shapes); **`restart/<source>/ok {pid, generation, verified: true}` is written only by the deferred verifier** — no caller logs `ok` because a child handle came back. Crash rows (#76 A3): `crash` / `crash_loop` / `config_error` carry `cause` + `fingerprint` from the injected stderr classifier (`suspectedCause` while the cause has a corroborator but no independent fact has agreed yet); ONE follow-up `crash_cause/crash_classifier/{failed\|info} {cause, fingerprint, corroborated, by, suspectedCause}` lands after the async facts read; a latched mismatch writes ONE `version_mismatch/<boot\|crash\|runtime>/failed {expected, running, source}` (A4; `runtime` = the installed tree is not the pin). `gateway-state.json` persists `cause` and `versionMismatch` beside the headline. **Stage 3 (#76 B1):** `repair/structural/{ok\|failed\|skipped} {cause, fingerprint, corroborated, by, plan[{step, outcome}], paused, verdict, runId}` — ONE row per structural repair run (rungs `rename_exec_approvals` → `relaunch` for `legacy_exec_approvals`; every other corroborated version-family cause is plan step `ladder → no_remedy` and pauses at once, because the pin is the only build; `skipped {reason: auto_repair_paused \| operation_in_progress \| lifecycle_operation_in_progress \| unavailable}` when it stood down; the relaunch it drives is `restart/repair/structural/…`); `auto_repair_paused/<source>/failed {cause, fingerprint, reason: structural_repair_failed \| replacement_exited_twice, attempts, installedVersion, lastPlan, plan}` when the pause latches (a `kCriticalEventTypes` member — the incident escalates) and `repair/<source>/ok {pauseCleared: installed_version_changed \| healthy_acceptance \| operator_resume}` when it clears; `repair/<source>/skipped {reason: auto_repair_paused}` / `restart/<source>/skipped {reason: auto_repair_paused}` while paused; `repair/<source>/skipped {reason: repair_attempts_exhausted, attempts, limit}` past `kWatchdogMaxRepairAttempts` (automatic sources only); The pause is persisted to `<managedDir>/auto-repair-pause.json` (`{ at, cause, fingerprint, installedVersion, attempts, lastPlan: { rung, outcome }, reason }`, `writeFileAtomic`) and re-armed by `createWatchdog` for the same `installedVersion`. |

Status scalars added for the UI (`watchdog-status-fields.test.js` pins the `null` defaults): `versionMismatch`, `autoRepairPaused`, `lastExit.cause`; the reducer's `down` reason reads `kAutoRepairPauseCopy` / `kRepairAttemptsExhaustedCopy` (§4 row 5).

`pendingReplacement` (`getStatus().replacementPending = { pid, source, intent, since, deadline }`) is installed BEFORE the launch call with a generation watermark, so a launch handler that fires during the call is matched, never missed; once the launch result has filled in OUR generation, a launch payload must match it exactly (the watermark rule applies only while the generation is still unknown), so a foreign launch with a higher generation — boot, the restart route — is never taken for ours. It resolves in exactly one of four ways: a healthy + ready probe whose identity was observed (matching launch payload, or a serving-pid snapshot containing only our launcher/worker) → `ok {verified: true}` and ONLY THEN the `repairAttempts` / `crashTimestamps` / `awaitingAutoRepairRecovery` reset; an exit matching its generation or launcher pid → `failed {replacement_exited}` then normal crash classification (also when the generation fence marks that exit a stale predecessor); the deadline (`kGatewayRestartReadyTimeoutMs`, evaluated AFTER the tick's probe result so identity arriving on the deadline tick still wins, and again at the head of `runRepair` so a pending that outlived its budget while probes were failing cannot block repair) → `failed {replacement_not_ready}`, `health = "unhealthy"`; a newer relaunch → `failed {replacement_superseded}`. **A pending replacement blocks new relaunches** (repair, probe death, medic) until it resolves — degraded ticks cannot supersede-and-extend forever, and a later `child_retained` never clears the obligation. `runRepair().ok` is false whenever the relaunch failed or aborted; `pending: true` while unverified; `verdict` is read from state after the verify probe.

Each admitted automatic Doctor attempt is charged exactly once immediately before execution. Its sequence travels with the pending replacement, so a successful Doctor followed by a failed replacement still consumes the attempt. A health callback started before that attempt, or for an obsolete replacement, cannot reset or charge it again. Doctor exhaustion leaves ordinary crash-relaunch backoff available; only independently corroborated structural failures can create the persisted repair pause.

Health-tick ordering on a green `/health` (`applyHealthyProbeResult`): **liveness → readiness → identity → recovery → incident close → `onHealthy` → verified `ok`**, applied only by the **newest completed probe (#87)**. `runHealthCheck` stamps each probe `{ seq, servingSeq, gatewayStartedAt, repairAttemptSeq, lifecycleAtStart, source, startedAtMs }`; `claimProbe` advances `lastAcceptedProbeSeq` only when a verdict is APPLIED, and `isProbeSuperseded` (older seq, moved generation, new repair attempt) is a fence at four points — after `/health` (1), after `/readyz` inside `evaluateReadiness` (2), before the readiness write (3) and after the recovery notice (4); a superseded probe returns `false`, writes nothing and logs one console line. Fence 4 also latches on lifecycle: the claim's latches wrote `running`, so any other lifecycle after the notice await is an exit/stop that landed meanwhile → identity-only result, nothing more written — the incident the exit kept open stays open (#87 G1). Port truth is written first (`applyLivenessPortTruth()`: the failure counters, the degraded episode fields and `health: healthy`); `evaluateReadiness()` runs inside try/catch (a throw → `readiness: "unknown"`, one `readiness_probe_error` row, an open episode closed as assumed, recovery proceeds), writes NOTHING — not even the safe-mode axis, which is committed post-claim by `applyReadinessObservation()` → `applySafeModeObservation()` with its notices detached (`void notifySafeMode`, #87 G2), so no await separates fence 2 from the claim — and returns `{ superseded, observation }`; fence 3 additionally discards a probe whose lifecycle left `running` AND changed since the probe started (`lifecycleAtStart` — an unchanged `crashed`/`crash_loop` is the gateway coming back and proceeds); after fence 3 the probe claims its seq, port truth is re-asserted and the latches apply (`applyLivenessLatches()`: lifecycle, `lastExit`, backoff, incumbent conflict/grace, rollback request, expected-restart window, crash recovery, uptime) so both axes commit together; `applyReadinessObservation()` then writes the telemetry — `readinessProbe`, `readinessStatus`, `eventLoopDegraded`, `readyzFailing`, the safe-mode commit (`safeMode` / `suppressedChannels` / the `safe_mode` row, notices detached — G2), the `event_loop_pressure` / `readiness_probe_error` rows (per-transition, 10-min / 5-min floors) — runs the transitional clock (any non-transitional body clears it) and classifies the body, and the verdict lands: `applyReadinessVerdict()` for a consumed non-transitional body (`readiness` / `readinessReason`, the health degrade + retry re-arm, the `readiness_degraded` `failed`/`ok` transition rows, `readinessEpisodeSeq` on a `""→key` transition, and the DETACHED `runAdvisoryDoctorHint()` — never awaited, at most one collector spawn per failing-component key per `kAdvisoryDoctorFloorMs` and one per `kAdvisoryDoctorGlobalFloorMs` (2 min) per generation regardless of key — a same-key episode inside the floor logs `floor`, a new key inside the global one logs `floor` … `(global)`, neither spawns (#87 F4) — but the turned-away key is remembered (`advisoryDoctorDeferred {key, episodeSeq}`, one `floor` line per deferred episode) and the episode's later same-key probes re-run `maybeSpawnAdvisoryDoctor`, spawning once both floors allow (#87 G3); its `readiness_advisory` row attaches only while the same generation + `repairAttemptSeq` + episode + key is still current — the key survives a liveness flap, so a Doctor settling while `/health` is briefly down still attaches (#87 F2) — and the collector's spawn postdates the probe (a `budgetExpired` collector answer is `unusable`, never re-joined, #87 F8)); `readiness: "not_ready"` + `readinessStatus` for a transitional `starting` / `draining` body inside `kGatewayRestartReadyTimeoutMs` (past it `readinessTransitionalExpired` makes the same body a real not-ready); the **recovery hold** when the body could not be read (`unavailable | timeout | malformed`) and this generation's last CONSUMED `/readyz` said not ready — `readinessDegradedKey !== ""` (the key survives a liveness flap, which resets `readiness` to `unknown`; it is cleared only by a ready body, a fail-open or a generation change), the transitional clock `readinessTransitionalSinceMs != null` (it survives a flap the same way, #87 F1 — the hold then keeps the transitional flavour: no degrade, the 5 s cadence via the bootstrap loop or the recheck shot), or `readiness === "not_ready"` — (no `unknown` write, no recovery — bounded by the same budget, then `readiness_probe_error {kind, recoveryAssumed: true, heldMs}` and fail-open; `unsupported` / `unconfigured` fail open at once; every fail-open closes an open degradation episode with `readiness_degraded ok {recovered, assumed, kind}` and clears `readinessDegradedKey`, so the same components afterwards open a new episode); otherwise `unknown` as before. A pending-but-unobserved replacement stops the tick at `health_check/ok {replacementPending: true}` (liveness only — no recovery row, no incident close, no `onHealthy`, no counter reset; the stale-key reset in `applyReadinessVerdict` — `!activeIncidentKey && readinessDegradedKey` → new episode — is skipped while a replacement is pending, so its not-ready probes share ONE opening row and episode, #87 F3); a held probe error restores `health: degraded` (`readiness_failing`) and re-arms `scheduleDegradedHealthCheck()` BEFORE the identity gate (unless transitional, where the recheck timer supplies the cadence) and writes the deduped `health_check/ok {readinessPending, readinessProbe}` row; a transitional not-ready takes `recordPendingReadinessRow()` (the shared "up but not recovered" tail the held row uses too: deduped `health_check/ok {readinessPending, readinessStatus}` row, `evaluatePendingReplacementDeadline()`, NO incident / hooks / notice — the bootstrap loop or a single-shot `readiness_recheck` timer supplies the 5 s cadence; a shot whose tick was skipped — pending exit classification, operation in progress, `healthProbeSeq` unchanged — re-arms itself while the generation is still transitional and running, #87 G4); a real `readiness: "not_ready"` takes the §5 `degraded (readiness)` branch (`onUnhealthy`, incident stays open or `gateway_readiness` opens); only healthy + ready + identity-clear emits the recovery row and notice (the notice reads "🟢 Gateway running again — readiness unverified" when readiness failed open — `readiness: "unknown"` at step 5, #87 F7), `closeIncident()`, `resetDegradedRetryBackoff()`, `releaseChannelHooks.onHealthy()` and, last, the verifier's `restart/<source>/ok {verified: true}`. `resetReadinessAxis()` (every failed liveness probe, and the first step of every generation change) clears readiness, `readinessReason`, `readinessStatus`, `readinessProbe`, `eventLoopDegraded`, `readyzFailing` and the armed recheck shot — the AXIS only; the episode key `readinessDegradedKey`, the transitional clock (`readinessTransitionalSinceMs` / `readinessTransitionalExpired` — a flap never restarts the X2 budget, #87 F1), the hold clock `readinessProbeErrorSinceMs` and the telemetry floors — the `event_loop_pressure` episode (10 min), the per-kind `readiness_probe_error` floor (5 min), the per-key advisory Doctor floor (`kAdvisoryDoctorFloorMs`, 10 min) and the global one (`kAdvisoryDoctorGlobalFloorMs`, 2 min) — survive a liveness flap (so a flapping `/health` cannot turn the next `/readyz` transport error into an assumed recovery, RT2 / F1) and reset only on a generation change (`resetReadinessGeneration()` = axis + key + transitional clock + hold clock + `resetReadinessTelemetryFloors()`: launch, classified exit — incl. `onGatewayExit`, benign exits and incumbent adoption — the adoption of a DIFFERENT root pid while already running (`onGatewayLaunch`'s identity-only branch resets readiness, never health / counters / the incident, #87 G6), expected restart, relaunch request, start, stop). A new generation is therefore a new readiness episode (TODOS T-e, done): a relaunched gateway failing on the SAME components writes its own `readiness_degraded/failed` row and bumps `readinessEpisodeSeq` (RT1), while a ready body in the new generation has no episode to close (the recovery row is the close); every fail-open also clears the key, and `readinessEpisodeSeq` is monotonic. The mid-restart `health_check/ok {ok, skipped, midRestart, expectedRestartActive}` row written inside an expected-restart window carries `skipped` so the incident tracker never closes an incident on the old process's answer. `runHealthCheck` returns a structured `{ probeOk, healthy, ready, identityClear, midRestart, verdict }` whose truthiness stays "the liveness probe passed" for legacy call sites; `verifiedHealthy` requires all of `probeOk && healthy && ready && identityClear && !midRestart`.

Exit-1 ownership conflicts (`classifyOwnershipConflict` over `kGatewayOwnershipConflictPattern`, stamped against 2026.7.1-2 and 2026.9.1-beta.1) are classified from stderr wording, not queried from the upstream lock: `gateway_conflict` (`another gateway instance is already listening`, `gateway already running (pid N)`, `failed to acquire gateway lock at`, `owns state-lifecycle`, `existing gateway did not become healthy`) and `state_writer_conflict` (`state directory is locked by <role> (pid N)`, `another embedded OpenClaw state writer is active`, `failed to acquire gateway state ownership`). Inside the startup window the exit is corroborated by an incumbent probe: a healthy port → benign `incumbentConflict` row plus identity adoption, no crash count; no healthy gateway → `degraded` + incident + one notice naming the case (pid/role only). A `gateway_conflict` holder that stays unhealthy is later replaced by repair (`intent: "replace"`); a `state_writer_conflict` is transient contention that neither Doctor nor a cold restart can resolve, so it only gets backoff relaunches (`relaunch_if_absent`), never `doctor --fix` or `gateway stop`. A third kind, `owner_lease_held` (2026.9.4+: "Another Gateway owner lease is still active for this state directory" — the `state_leases` row, scope `gateway-owner`, is inside its 300 s TTL and the starting gateway could not prove its holder dead, typically because the holder was the previous container and the hostname differs), rides the same transient ladder with one difference: the relaunch waits for the lease's recorded `expires_at` (read-only from the state DB via `openclaw-owner-lease.js`, re-read every degraded tick; unreadable → the full TTL) instead of the crash backoff, and a lease that keeps renewing across the relaunch budget latches as "another gateway is running against this state directory". The one write AlphaClaw makes on that table is `reclaimStaleForeignGatewayOwnerLease`: while waiting, each tick deletes the row only if its holder is on ANOTHER host, has missed ≥ 3 heartbeats (90 s), and the DELETE's owner + last-heartbeat fence still matches inside a `BEGIN IMMEDIATE` transaction — a same-host row is upstream's to judge, a beating holder is never removed — then relaunches at once (a 5-min TTL wait does not fit the container tier's 5-min health budget, nor an operator's patience).

**Re-ownership spike trigger:** if production-measured unified-state staleness p95 (real gateway death → state change) exceeds 15s after event-driven probes ship, schedule the child re-ownership spike (deferred item).

---

## 10. Temporal truth

Crash obligations and repair cleanup ownership extend this model without
changing its readiness or serving-identity rules. See
[Reliability ownership](reliability-ownership.md#crash-recovery-and-repair-cleanup)
for the retained recovery record, cancellation barrier and operator status.

- The reducer persists `{state, since, bootId}` **on transition only**; `since` never re-derives on read.
- Every input source carries its own `observedAt`; the reducer output includes per-source freshness.
- Initial missing observations remain unknown. When the server marks a snapshot stale or its observation ages past 15s, the UI prefixes the state label with “Last known —” and shows “Status updates unavailable.” Receiving a heartbeat alone cannot refresh that observation.
- Elapsed/uptime is rendered **client-side** from `since` (reuse `formatDuration`) — frames never carry preformatted durations.
- REST and SSE share `snapshotEpoch`, `snapshotRevision`, observation `timestamp` and `snapshotStale`. Successful observations and freshness transitions advance the revision. SSE change detection excludes volatile timestamps/revisions but includes freshness transitions; a ≥1 frame/10s heartbeat bounds transport staleness detection. Obsolete request/stream generations and older revisions cannot replace newer evidence; a new process epoch survives a wall-clock rollback.
- Boot reconciliation: on start, operation records from a previous `bootId` are closed as "interrupted restart" so a reconnecting UI always gets a terminal answer.

---

## 11. Deferred Idle-Queued Gateway Restarts (GST-6700)

Routine gateway restarts default to `when: "idle"` so configuration updates wait for active conversations and runs to finish instead of cutting off live sessions:

- **Authoritative intent store (`<managedDir>/alphaclaw-restart-intent.json`, mode `0600`):** Single-slot durable store (`schemaVersion: 2`) holding `activeIntent` (`mode: "idle" | "at" | "now"`, `state: "waiting" | "committed" | "suspended_failed" | "prelaunch_refused"`, pinned `activeAliases` up to 64 without eviction while active), `terminalReceipts` (retained 24h from `completedAt`, max 32), and `lastVerifiedLaunch` (with spawn-time `effectiveInputsHash` and `coveredReasonRevision`). Corrupt/unreadable state fails closed (`503 config_unreadable`) and is probed by Doctor.
- **Fast admission & receipt lookup:** `POST /api/gateway/restart` with omitted `when` (or `when: "idle"`) validates input, checks principal+digest-scoped idempotency and 5-check spawn-verified cooldown (`ALPHACLAW_RESTART_COOLDOWN_SECONDS`, default `300`), commits `activeIntent` atomically, returns `202 Accepted` with opaque `queueId` and `requestUrl`, and kicks a single-flight watcher. Pre-POST handles (`Idempotency-Key` or `X-AlphaClaw-Confirm-Id` header via `GET /api/gateway/restart/requests`, or `GET /api/gateway/restart/requests/:queueId`) reconcile dropped responses read-only without re-sending mutations.
- **Provisional `checking` phase & commit boundary:** A 30s watcher runs ONLY while an idle intent is `waiting` (routine `lastCheck` stays in memory). Before any watchdog suppression or restart-history write, the worker enters a cancellable provisional `checking` phase: acquires the full `kGatewayRestartLeaseMs` lifecycle lock, acquires box-lock non-blocking, runs prelaunch/plugin prep (hard prelaunch refusal pauses cleanly as `prelaunch_refused`), checks graceful-ask eligibility, and takes a final fresh probe (`<= 5s` earliest observation) with `gateway.restart.preflight` evaluated LAST after paginated `sessions.list` (`archived: "all"`, `sortBy: "activity"`) and in-process `chat-ws` live counts. Only after verified quiet + current generation + unchanged serving generation does it persist `state: "committed"` with one `operationId` and run `stopGatewayLadder({ requireGracefulAsk: true })`. Post-commit failures pause in `suspended_failed` instead of retry-storming.
- **Human quiet window & observable detector boundary:** Default cool-off is `ALPHACLAW_DEFERRED_RESTART_QUIET_MINUTES=10` (deployment env only, `0..120`). Conservative human session classification covers DMs, Telegram groups/topics, webchat, and unrecognized channels while excluding verified cron/subagent/relay/hook/heartbeat/system rows. Inside a human session's transcript tail (`evaluateTranscriptTailForQuietWindow`), steps of a scheduled automation turn (OpenClaw `2026.12.4` topic crons: a user turn with `provenance.kind: "internal_system"` and `sourceTool` `cron_execution`/`cron`/`cron_failure_repair`, followed by steps sharing one non-empty `runId` never seen on a human turn) do not reset the quiet window (GST-6851); a tail truncated before the cutoff gets one bounded `limit: 100` expansion fetch inside the existing inspection cap and 3500ms budget, and human turns, missing/mismatched `runId`s, and unreadable or inconsistent tails still fail closed. **Explicit OpenClaw `2026.12.4` boundary:** stock `gateway.restart.preflight` reports `0` for Control UI `terminalSessions`; active chats, DMs, group topics, crons, queued turns, and exec sessions are covered, while interactive Control UI terminal execution is not observable from stock preflight.
- **Shutdown fencing & downgrade:** `restartScheduler.beginDrain()` runs first in `server-lifecycle.js` `drain()`. On downgrade to a pre-intent-store release, cancel or let any active intent settle first because older binaries only read `alphaclaw-restart-schedule.json`.
