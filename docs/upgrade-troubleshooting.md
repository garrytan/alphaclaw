# Upgrade troubleshooting

Operator runbook for the gateway failure states an AlphaClaw deploy or an
OpenClaw pin bump can surface (Health page, notifications, watchdog events).
AlphaClaw runs exactly the `openclaw` version pinned in its `package.json`;
the only way to change OpenClaw is to deploy an AlphaClaw release with a
different pin. There is no in-app version switch, rollback or AlphaClaw-side
backup ladder. Background: issues
[#18](https://github.com/chrysb/alphaclaw/issues/18),
[#20](https://github.com/chrysb/alphaclaw/issues/20),
[#54](https://github.com/chrysb/alphaclaw/issues/54) and
[#76](https://github.com/chrysb/alphaclaw/issues/76).

On the first boot of a new pin, AlphaClaw runs `openclaw doctor --fix` once
before the gateway starts (upstream defers legacy repairs and database
migrations to it) and records the version it completed for in
`<root>/.openclaw/.alphaclaw/openclaw-boot-migration.json`. A Doctor run that
fails or times out sends a notification naming the reason and the gateway
starts anyway; the watchdog's crash classifier and startup medic own whatever
the build then rejects. To retry by hand, run `openclaw doctor --fix` from the
Health page terminal, read its output, then restart the gateway.

The same file keeps `lastOutcome` (the newest Doctor run from boot, watchdog
repair or medic: status, failure class and reason, the line OpenClaw failed
on, whether OpenClaw took its pre-repair safety snapshot and why not, and how
long it ran). After a **deterministic** boot failure (a refusal OpenClaw would
repeat on the same state) it also keeps `failed`. While `failed` matches the
current state (both versions, the Doctor-relevant config, the state
directory's layout and ancestor permissions), later boots skip the
version-change Doctor and start the gateway at once instead of rerunning the
same failure for minutes. Any change to those retries it, and an unchanged
state still retries once every 24 hours. Timeouts, cancellations, a full disk
and a busy state are never remembered. `alphaclaw diagnose` shows all of it
under OpenClaw.

## Rolling back a one-way pin migration (e.g. 2026.12.7 → 2026.12.4)

When an OpenClaw pin advances SQLite schemas (such as 2026.12.4 → 2026.12.7,
state 41 → 42 and agent 43 → 45), older OpenClaw binaries refuse the migrated
databases. Always capture a verified archive before upgrading (**Back up now**
or `openclaw backup create --verify`).

To roll back cleanly:

1. Stop the entire AlphaClaw deployment/container so the watchdog cannot
   relaunch the newer binary mid-restore.
2. Stage or deploy the older AlphaClaw release first so the older `openclaw`
   binary performs the restore.
3. Move the failed state directory aside intact (never delete it, and do not
   leave `OPENCLAW_STATE_DIR` pointing at the migrated schema-42/45 directory,
   since `2026.12.4` refuses to run even `backup restore` while its configured
   state directory holds newer schemas), then restore the pre-upgrade archive
   into a fresh staging directory with the older binary:
   `openclaw backup verify <archive>` followed by
   `openclaw backup restore <archive> --target <fresh-dir>`.
4. Keep the restored archive's own `openclaw.json` (do not overwrite it with a
   newer `.alphaclaw/openclaw.json.pre-<version>` file), confirm every
   restored database matches the target release's schema, swap it into place,
   and start the older release. Never restore a partial `*.scoped.bak` copy in
   place of a full database.

If a deployment uses `ALPHACLAW_OPENCLAW_PACKAGES` and the bin-phase package
check refuses the pinned package (for example `no_entry_for_pin` or
`sha_mismatch`), AlphaClaw holds both `openclaw doctor --fix` and gateway
launch so the stock binary never performs a one-way schema migration before the
pinned package is fixed.

## Symlinked state directory (`Atomic replace parent must be a real directory`)

OpenClaw 2026.10's file writer refuses to replace a file whose parent
directory is a symlink. On a layout where `/data/.openclaw` is a symlink (for
example to `/data/<deployment>/<agent>`), every `doctor --fix` and
`openclaw config set` failed with `Atomic replace parent must be a real
directory: /data/.openclaw` (#144). From v0.10.6 AlphaClaw points
`OPENCLAW_CONFIG_PATH` at the resolved directory (the symlink's target) for the
gateway, Doctor, the CLI, cron and the Health page terminal. `OPENCLAW_STATE_DIR`
and `XDG_CONFIG_HOME` stay on the symlink path on purpose: OpenClaw keys cron
jobs by the state path, and resolving it would hide every existing job (#117,
#118). Nothing to do on your side; the first boot of v0.10.6 reruns the Doctor.

On the same layout OpenClaw also skips its pre-repair snapshot when a parent
of the state directory is group- or world-writable without the sticky bit:
`Original state capture was unavailable: SQLite staging ancestor must not
allow another user to replace its child: /data`. Doctor continues without it,
and AlphaClaw says so in a notification, the boot report's
`captureUnavailable` and diagnose. To let OpenClaw take the snapshot, set the
sticky bit on the directory it names (`chmod +t /data`). That keeps group
write and only stops users from replacing each other's files. Snapshots are
written next to the state directory (`<state>.update-captures/`), are not
part of backups, and need free space about the size of the state databases.

## The workspace folder moved (`now resolves to …, but its saved setup records belong to …`)

OpenClaw 2026.10's Doctor checks that each workspace still lives where its
saved setup records say (`core/doctor/workspace-alias`). When the workspace's
real path changed after those records were saved, for example because
`/data/.openclaw` later became a symlink into a bigger repository, the data
upgrade stops with `Failing check workspace-state (step-threw): Workspace path
<path> now resolves to <new>, but its saved setup records belong to <old>`.
OpenClaw rebinds the records only after a confirmation, and `doctor --fix
--yes` never gives one, so Retry upgrade fails the same way every time.

The upgrade card says the workspace folder's real location changed from
`<old>` to `<new>` and offers **Confirm the workspace moved** instead of
Retry upgrade. Confirm only if it is the same workspace and its folder really
moved; if the path points somewhere new by mistake, restore the original link
instead. Confirming stops the gateway, runs `openclaw doctor --fix --force
--yes` in the same stopped window Retry upgrade uses (the watchdog does not
relaunch the gateway mid-run), re-applies AlphaClaw's settings and starts the
gateway again. OpenClaw moves its setup records and file-verification history
to the new path and changes no workspace files.

`--force` has no per-check form (`--only` works only with the read-only
`--lint`). In the pinned OpenClaw it changes two things in a `--fix --yes`
run: it confirms this move, and it lets Doctor rebuild stale Control UI
assets, which needs OpenClaw's source checkout (`ui/package.json`); the npm
package AlphaClaw installs has none. The gateway-service repair only prints a
different note, and AlphaClaw installs no gateway service.
`tests/live/workspace-alias-move.e2e.test.js` fails when a pin bump adds
another `--force` consumer.

The action is human-only: the admin manifest denies
`POST /api/openclaw/boot-migration/confirm-workspace-move` to the agent and the
route refuses an agent actor itself. The request repeats the two paths the
operator saw and is refused (`workspace_move_changed`) when OpenClaw now
reports different ones. When OpenClaw won't rebind even with a confirmation
(the original folder still exists, the new location already has its own
records, the destination is missing, or another configured path still points
at the old location), the card shows OpenClaw's reason and no Confirm button.

## Configuration rejected

A genuine configuration rejection names what OpenClaw rejected. On an
`EX_CONFIG` exit the startup medic removes the rejected keys and announces it;
**Repair** runs the Doctor configuration repair and a verified relaunch.
**Restart** does not run Doctor. A refused or skipped request is not a
successful repair, and a pending replacement is not recovered until current
readiness is verified. When the medic latches, fix the blamed keys by hand.

## Managed deployment accepted or unknown

The AlphaClaw update card retains a provider attempt after reload or restart.
**Accepted** means the provider acknowledged the request; **Unknown** means the
request may have been accepted despite a lost, timed-out or invalid response.
Neither means the deployment finished. AlphaClaw does not resend automatically.
An unresolved attempt blocks only another AlphaClaw update submission; gateway
restart, repair, **Back up now** and watchdog recovery remain available.

Open your deployment provider and verify the attempt has **finished or been
cancelled, with no deployment pending**. Then, as a human admin, use the update
card's **Provider finished the deployment** or **Provider cancelled or did not
deploy** action. The confirmation records `deployed` or `not_deployed` and
unlocks another submission. It does not trigger an update or certify
gateway health. If the local request is still active, wait for its bounded
completion before resolving it. Refresh if another operator resolved a different
attempt or outcome.

Do not delete `managed-update-attempt.json` to clear this state. It is the durable
record that prevents a duplicate deployment. If Doctor reports it unreadable,
preserve its bytes and any backup, check the provider first, then recover the
record with operator assistance. Reverting AlphaClaw does not cancel an already
submitted deployment; preserve the record through a version-advancing revert.

If a new submission returns `managed_update_audit_pending`, restore watchdog
database access and retry the status read. AlphaClaw retains unrecorded audit
transitions in a bounded backlog; it blocks new submissions when that backlog
fills, while allowing the current attempt to finish or be resolved. Do not
clear the attempt file to bypass this condition.

## Pending recovery or `cleanup_blocked`

The Health page card names the condition delaying crash recovery and shows its age
and next check. Maintenance and failed restarts do not erase the obligation.
After the competing operation finishes, recovery retries automatically. An
explicit stop of the watchdog during AlphaClaw shutdown cancels it; a launched
or adopted successor takes ownership while
warming up.

Cancelling a repair invalidates its write authority immediately, but queued
gateway operations wait until the process group has stopped and the Doctor
restore guard has finished. After fifteen seconds without confirmation, the
card shows **Repair cleanup needs attention** with the tracked process identities.
There is no automatic force-unlock. Use the rescue session to inspect the tracked
writers, confirm identity before stopping them, and confirm they have exited
before restarting AlphaClaw. Retain the repair log and watchdog events for diagnosis.

## `doctor_restored_stale_config`

**What it means:** during a repair pass, the doctor tried to restore a
last-known-good `openclaw.json` that was *staler* than your live config.
AlphaClaw detected the stale restore and reverted it — **your config is
unchanged**.

**Next steps:** nothing is broken; the event is recorded so you know the
doctor's snapshot had fallen behind. If it repeats, check that config edits
are going through AlphaClaw (which refreshes the last-known-good snapshot)
rather than hand-editing the file while a stale snapshot sticks around.

## Box was on the removed beta/dev channel

Releases up to v0.9.98 had an Upgrade tab that could run a beta, stable or dev
build on top of the pin. On the first boot of a newer AlphaClaw the bin phase
retires that switch once: it removes the old PATH shim
(`<root>/.openclaw/.alphaclaw/bin`), moves `openclaw-channel-state.json` aside
to `openclaw-channel-state.json.retired-<ts>`, and records what the box was
running in `openclaw-channel-retired.json` (same directory). The box then runs
the pinned OpenClaw. After the notifier is up, the server sends **one** notice
naming the build the box ran and removes the BETA/DEV Control UI stripe the old
switch wrote into `openclaw.json`. Only a box that ran ahead of the pin (a
beta or dev build, or a stable newer than the pin) gets the notice; a box on
the pin or an older stable just moves forward.

The risk is data written by a newer build. If the old overlay migrated the
databases past what the pin can open, the gateway crashes with
`state_schema_too_new` or `agent_schema_too_new` and auto-repair pauses (see
[Auto-repair paused](#auto-repair-paused)). There are two recoveries:

1. Deploy an AlphaClaw release that pins that OpenClaw version or newer.
2. Restore a backup taken before the switch, using OpenClaw's own restore
   procedure (see [Back up now](#back-up-now)).

AlphaClaw does not attempt either on its own. The old overlay store
(`<root>/openclaw-overlay/`, named in the notice when present) is no longer
used and can be deleted once the gateway runs. `alphaclaw diagnose` shows the
retirement record under **OpenClaw** (`retiredChannel`) and the boot report's
`retiredChannel` field.

## Back up now

The Home page's **Backups** card runs OpenClaw's own backup:

```bash
openclaw backup create --output <root>/backups/openclaw --verify --json
```

`POST /api/openclaw/backup` starts it in the background (one at a time;
`409 backup_in_progress` while one runs) and `GET /api/openclaw/backup`
reports `running` plus the last result: the archive path and size, or the
error (the CLI's last stderr lines, or "did not report a verified archive").
A run gets 30 minutes plus 2 minutes per GiB of state, at most 12 hours (the
full 12 hours when the state cannot be measured quickly). A run that times out
or fails removes the unfinished `.openclaw-backup-publish-*` staging folder it
created, and a timed-out result records `timeoutMs` and `stateBytes`.
The result lives in memory only, so it resets when AlphaClaw restarts; the
archive itself stays in `<root>/backups/openclaw`. AlphaClaw adds no quiesce
or restore of its own, but it does prune old archives. The watchdog's
30-minute retention sweep always keeps the newest
`ALPHACLAW_BACKUP_RETENTION_KEEP` archives (default `3`, `1`–`100`) and every
archive younger than `ALPHACLAW_BACKUP_RETENTION_DAYS` days (default `7`,
`1`–`3650`), and removes the rest one at a time. It only removes regular files
named like OpenClaw's own archives (`<timestamp>-openclaw-backup.tar.gz`) and
owned by AlphaClaw's user, never anything a process holds open. The same sweep
and settings cover the relay and hook ingress backups written beside the
archives and OpenClaw's Doctor and update captures. Both settings are
deployment env only, never honored from `.env`.

To see what is there, the **Backups** section of `alphaclaw diagnose` (or
`GET /api/diagnose`) lists every entry in the backups directory, newest first,
with its size, and `GET /api/box/disk` lists each archive with its retention
verdict: `kept_newest`, `kept_recent`, `due`, or `not_managed` with the reason.
If the volume still fills, lower the two settings or delete archives yourself.

Restoring is OpenClaw's own procedure. `openclaw backup verify <archive>`
checks an archive, and `openclaw backup restore <archive> --target <dir>`
extracts it into a fresh staging directory (see `openclaw backup --help` and
<https://docs.openclaw.ai/cli/backup>). Stop the AlphaClaw deployment/container before moving restored files into place
(stopping only the gateway lets AlphaClaw's watchdog relaunch OpenClaw
mid-restore), and keep the current state directory until the restored gateway
is verified healthy.

## Why a restart waits before stopping OpenClaw (restart classes)

Every restart first asks OpenClaw to finish its active work
(`openclaw gateway restart --wait <grace>`), then stops it. How long that
grace is depends on who asked (v0.10.57, logged on the first ladder line as
`restart op=<id> requested source=… class=…`):

| class | who | grace |
| --- | --- | --- |
| `routine` | the Restart button, Retry upgrade, a channel or team change (`api:*`, `channels:*`, `team:*`) | `ALPHACLAW_GATEWAY_RESTART_GRACE_SECONDS` — default 180 s, clamped 30–300 |
| `repair` | the watchdog replacing an unhealthy gateway (`watchdog:repair_replace`), or a caller with no source | 30 s |
| `memory` | the pre-OOM memory mitigation (`watchdog:memory_mitigation`) | derived from time to exhaustion (see `drainBudget` on the event) |

The grace is a ceiling, not a delay: an idle gateway stops in about a second.
A routine restart waits because an agent turn that is mid-run when the
gateway stops is lost, and on Oct 22 a 30 s grace cut one short. While a
routine restart waits, the restart card reads "asking OpenClaw to finish its
current work (up to 3 min)" and shows **Restart now**: it ends the wait and
stops OpenClaw at once (SIGTERM), interrupting whatever is still running. The
log says `restart op=<id> expedite requested=true actor=…` then
`asking status=expedited`, and the stop evidence reads "cut short" instead
of "refused". The agent cannot press it (`/api/gateway/restart/expedite` is
human-only).

OpenClaw 2026.11.5 sometimes restarts inside the same process instead of
exiting (it logs `[gateway] … falling back to in-process restart` when it
cannot write its restart handoff). Its drain is already done, so since
v0.10.274 AlphaClaw ends the wait at once, logs `asking
status=restarted_in_place`, stops it with SIGTERM and starts a fresh gateway;
the stop evidence says OpenClaw restarted inside the same process.

When a managed gateway logs that it has finished closing and will exit,
AlphaClaw gives it eight seconds to do so before sending SIGTERM (`asking
status=closed_not_exited`). A closed port alone does not shorten the wait:
OpenClaw can still be settling session work after it closes the listener.

To change the grace, set `ALPHACLAW_GATEWAY_RESTART_GRACE_SECONDS` in the
deployment environment and restart AlphaClaw (it is read at process start and
never from `.env`). Values outside 30–300 are clamped with one warning line.

## Restart failed: couldn't stop the old gateway

**What it means:** a gateway restart (manual, API, agent-admin, env save,
repair, memory mitigation) reported **failed** with `code: "stop_failed"`
(or `stop_refused`; event `gateway_restart` with that code, notification
`restart-failed-<opId>`). AlphaClaw only calls a restart successful once
every pre-restart gateway pid is gone and `/readyz` answers from the new
`gateway run` child. The restart-required banner stays up and no autotune
stamp is taken from a child that never launched.

**Why it happens:** the stop ladder (`gateway restart --wait 30000ms` →
SIGTERM the gateway's process group → SIGKILL it) could not prove the old
gateway went down (`stop_failed`: a gateway pid still ran after SIGKILL, or
its `/proc` entry could not be read so its state is `unknown` — v0.10.1 no
longer counts a zombie, a pid that exited but was not reaped by its parent,
as alive), or refused to try (`stop_refused`: the port is held by a process
AlphaClaw cannot prove is the gateway — a foreign service on the gateway
port, two unrelated OpenClaw trees, or no `/proc` to read). An externally
supervised gateway that AlphaClaw adopted at boot IS stopped by the ladder.

**What the card says (v0.10.1 copy matrix, no sentence asks for a container
restart):**

| code | sentence | then |
| --- | --- | --- |
| `stop_refused` | Couldn't safely identify the running gateway, so nothing was stopped and your changes are not live yet. | Open View logs to see what holds the gateway port, then try again. |
| `stop_failed` (count known) | *N* gateway process(es) did not exit after SIGKILL, so your changes are not live yet. | Automatic recovery is checking now. |
| `stop_failed` (unverified) | Couldn't verify that *N* gateway process(es) exited after SIGKILL, so your changes are not live yet. | Automatic recovery is checking now. |
| `stop_failed` (no count) | Couldn't confirm the old gateway stopped, so your changes are not live yet. | Automatic recovery is checking now. |
| `launch_failed` | The old gateway stopped, but OpenClaw didn't start: *last error line*. | Automatic recovery is checking now. |
| `ready_timeout` | OpenClaw started but wasn't ready in time. | AlphaClaw keeps watching it. |

The recovery clause is what the watchdog's admission says it WILL do:
"Automatic recovery is checking now." (a note was filed and the 0/5/15/30/60 s
recheck ladder armed), "Automatic recovery is paused — press Resume repair
once to let it run.", "Automatic recovery is off — press Repair to run it.",
or "…could not run (*reason*)". A successful restart that had to force the
stop says so: "Running: restarted in 12s (forced; 2 other processes exited)".

**Where the evidence lives:** the Health page's **Restart evidence**
disclosure (admin sessions only; members and the agent actor get the
sentence, never pids) lists how the gateway was stopped, whether the graceful
ask ran or why it was skipped, the gateway processes that were stopped, the
non-OpenClaw processes that exited with the group, any still running, and the
processes that did not exit with their verdict. `alphaclaw diagnose` renders
the same record (**Restart operation** → timeline + stop evidence) plus
**Gateway identity**: what the last restart recorded, who holds the port in
`/proc` right now, and which `lsof` the ask would use.

**Log grammar** (`process.log`): one line per ladder event,
`[alphaclaw] restart op=<first 8 of operationId> <event> key=value …`, arrays
as compact JSON, every string redacted. Events in order:

```text
restart op=9e1e29ab identity owner=managed rootPid=4200 workerPid=4201 pgid=4200 gateway=[4201] helpers=1 other=[4312]
restart op=9e1e29ab asking status=skipped reason=no_lsof fix="install lsof (apt-get install -y lsof) — …"
restart op=9e1e29ab asking status=running graceMs=30000 lsof=shim lsofPath=/…/lsof-shim/lsof
restart op=9e1e29ab asking status=exited attempt=1 exit=1 class=unknown|rejected|failed ms=… line=…
restart op=9e1e29ab asking status=probe attempt=1 gateway=draining|closed|admitting|inconclusive
restart op=9e1e29ab asking status=reasking attempt=2 graceMs=…
restart op=9e1e29ab asking status=honoured attempts=… ms=… drainMs=…
restart op=9e1e29ab asking status=refused|expired exit=… class=… gateway=… attempts=… ms=… drainMs=… line=…
restart op=9e1e29ab asking status=restarted_in_place ms=… drainMs=… line=…
restart op=9e1e29ab stopping signal=SIGTERM target=group pgid=4200
restart op=9e1e29ab forcing signal=SIGKILL target=group pgid=4200
restart op=9e1e29ab stopped how=graceful|sigterm|sigkill ms=… gateway=[…] observedExits={…}
restart op=9e1e29ab stop_refused reason=unidentified_listener port=18789
restart op=9e1e29ab stop_failed survivors=[{pid,verdict,reason}] unverified=true|false
restart op=9e1e29ab launch pid=… generation=…
restart op=9e1e29ab launch_failed reason=port_held|exited_before_ready|stranger_serving|…
restart op=9e1e29ab ready_timeout budgetMs=300000 last=…
restart op=9e1e29ab ready ms=… downMs=…
```

**When the ask CLI exits non-zero (v0.10.49):** the exit code alone does not
decide. `openclaw gateway restart` waits only 10 s for the gateway to
acknowledge the request; under load that ack can arrive late, and the CLI
exits 1 with "gateway timeout after 10000ms … its outcome is unknown" after
the gateway already started draining. The ladder then probes `/readyz` every
500 ms. While the gateway is `draining` (503 `gateway-draining`), `closed`
(connection refused while its pids still run) or `inconclusive` (the probe
timed out), it keeps waiting, for at most the grace plus a 10 s ack window
plus OpenClaw's 15 s shutdown reserve. It escalates to SIGTERM only when
OpenClaw explicitly refused (`class=rejected`, e.g. "target gateway no longer
owns the active lock") or two probes in a row find the gateway `admitting`
work again. An `unknown` outcome against an admitting gateway (the request was
rolled back, as 2026.10.4 does after a stall) is re-asked once when at least
half the grace remains. `drainMs` is the drain OpenClaw announced: the smaller
of `--wait` and its supervisor's stop budget (under systemd,
`TimeoutStopUSec`). SIGTERM then gets 25 s (2026.10.6 drains a plain stop for
up to 20 s) before SIGKILL.

`asking status=skipped reason=…` carries the fix: `no_lsof` → install `lsof`
in the image (`apt-get install -y lsof`; the shim covers the ask until then),
`no_respawn_pinned` → unset `OPENCLAW_NO_RESPAWN`, `no_budget` → the
operation deadline cannot fit ask + SIGTERM + SIGKILL grace, `no_worker` →
no gateway worker pid was identified, `caller_disabled` →
`ALPHACLAW_GATEWAY_STOP_ASK=0` or a shutdown/replace caller.

**After the failure (v0.10.2):** when the port answers ready again the card
line changes to what happened: "Automatic repair brought the gateway back at
HH:MM — your changes are live." (the watchdog relaunched from the current
config; the restart-required banner clears for the reasons that restart
covered), "The gateway finished starting at HH:MM — your changes are live."
(a `ready_timeout` whose child came up), or "The gateway came back at HH:MM,
but AlphaClaw cannot tell whether your changes are live — press Restart to be
sure." (the recovery could not be attributed; the banner stays). The
down→up heuristic that used to clear the banner on its own is held while a
fresh failed restart is unrecovered. The record carries `recovered { by, at,
launchedAt, changesLive }` and the step `timeline` (`alphaclaw diagnose` →
Restart operation).

**Next steps:** for `stop_refused`, find what holds the port (`ss -ltnp` /
`alphaclaw diagnose` → Gateway identity) and stop it, then press Restart
again. For `stop_failed`, wait for the recovery clause to resolve (the
watchdog rechecks within the first minute and runs Doctor + relaunch when the
port is down); if the card still shows the failure after two minutes, open
View logs for the `stop_failed survivors=` line — a survivor with
`verdict=unknown` means `/proc` could not be read for that pid, a
`verdict=alive` survivor after SIGKILL is a kernel-stuck process.

## A turn was lost when the gateway stopped without a clean shutdown

**What it means:** after a gateway relaunch the watchdog sent "⚠️ The gateway
stopped without a clean shutdown, so a turn it was running was lost:" with the
session names, and the Health page has a `session_wedge` event with status
`alerted` and reason `lost` (v0.10.348). The log line is
`[alphaclaw] wedge-sweep alerted session=<key> reason=lost generation=<n>`.

**Why it happens:** OpenClaw 2026.11.5 and later resume running turns
themselves after a clean restart: a graceful stop marks every session with live
work, and the next gateway sends each one "The Gateway restarted while you were
working" (when a background command was running, 2026.11.6 adds "Background
exec processes were stopped; rerun them if still needed" and 2026.11.10 sends
an exec completion saying it "was stopped when the Gateway shut down"). A crash, a SIGKILL (the
watchdog's kill step, the kernel's out-of-memory kill) or a container that dies
writes no marker. OpenClaw 2026.11.5 and 2026.11.6 accept that loss by design:
nothing resumes the turn. OpenClaw 2026.11.10 resumes it too, when the boot
record it keeps names the dead process's lifetime, so on that pin this notice
means OpenClaw could not resume the turn (for example a resume it deferred
because the agent database was unavailable). After every launch, once the new gateway is ready + 90 s (AlphaClaw waits
up to 30 minutes for ready), AlphaClaw reads OpenClaw's `sessions.list` and
names each session whose last turn started before the launch, never ended and
has no live run. 2026.11.10 can lose a turn killed moments after it started
before the session row records the run; such a row has no start or end time, so
AlphaClaw also reads the last few messages of a session whose last message came
before the launch and names it when nothing came after that message. It looks back to the launch of its previous check (6 hours on
an AlphaClaw boot), so one loss is reported once, in at most one notice per
launch. A Doctor session whose restarted Doctor turn AlphaClaw stopped is
skipped.

AlphaClaw never resets or resumes a session, never reads OpenClaw's SQLite files
and never posts into the session's own chat; the notice goes to the watchdog's
admin targets.

**What to do:** open the session and send a message (for example "continue")
to pick the work up again. If SIGKILLs are frequent, look at why the gateway
did not stop cleanly: an out-of-memory kill (see Pre-OOM auto-restart) or a
restart's drain that ran past its kill step.

## Restart failed: the old gateway stopped, but OpenClaw didn't start / wasn't ready

**What it means:** `code: "launch_failed"` — the new `gateway run` exited
before `/readyz` answered (the card appends OpenClaw's last error line, e.g.
a configuration error, exit 78), or another process took the port between
stop and spawn; `code: "ready_timeout"` — the new gateway is up but did not
report ready inside the ready budget (`GATEWAY_RESTART_READY_TIMEOUT`,
default 300 s). On `ready_timeout` the child is left running: the watchdog's
readiness ladder (transitional budget → degraded → repair) owns it from
there, and Try again runs the ladder on it.

**Next steps:** View logs; for a configuration error run Repair (Doctor) or
fix the setting it names; for a lock wait ("waiting for OpenClaw's state
lock") let the other OpenClaw process finish, then Try again.

## Gateway is up but not ready

**What it means:** the watchdog reports `readiness: "not_ready"` with a
`readinessReason` naming the failing components (or `ready:false`; event
`readiness_degraded`, `degradedReason: readiness_failing`, ledger rows
`health_check/ok {readinessPending: true}` collapsed into one row plus a
count, notification "🟡 Gateway is up but not ready — <components>" once per
incident). The port answers and `/health` is green, but OpenClaw's own
`/readyz` verdict says the gateway is not ready — one or more components
(secrets, a channel, a plugin) have not come up, or the body says
`ready: false` outright. Since v0.9.75 AlphaClaw treats this as degraded, not
recovered: no "Gateway running again" notice, the incident stays open (a
`gateway_readiness` incident opens when none is), and a pending replacement is
not verified. Readiness alone never triggers `doctor --fix` — the
degraded-repair counter counts liveness failures only.

The one restart readiness can trigger is a **failed plugin hot reload**.
On OpenClaw 2026.11.4 a `plugins.entries` change makes the
gateway reload its plugins, and a plugin service that takes more than 5 s to
start fails it: `/readyz` then stays at 503 `failing: ["plugin-reload"]` with
`pluginReload.phase: "failed"` until a later reload succeeds or the gateway
restarts. When two `/readyz` reads at least 30 s apart both say `failed`, the
watchdog restarts the gateway once through the normal restart ladder (source
`watchdog`, reason `plugin_reload_failed`, notification "🟡 Restarting gateway:
a plugin reload failed and left it not ready"; ledger rows `repair` with
`trigger: plugin_reload_failed`). A reload still running (`reloading`,
`recovering`) never counts, and any other `/readyz` answer restarts the 30 s
clock. It restarts at most once per `openclaw.json` content: if the same
config fails again, it tells you once ("A plugin reload failed again …") and
leaves the gateway alone until the config changes. It follows the auto-repair
setting and every repair gate (a pause, a full disk, a running operation, the
box lock).

Since #87 the verdict is OpenClaw's, not AlphaClaw's. The `eventLoop`
diagnostic in the `/readyz` body ("event loop under pressure" in the
timeline, `event_loop_pressure` rows, `eventLoopDegraded` on status) is
telemetry and never opens a readiness incident on its own — upstream
documents that it "does not change the readiness result by itself"; the
Health page's gateway-health card shows pressure under a neutral LOAD label,
never the DEGRADED badge, unless `/readyz` components are also failing. Only
the newest COMPLETED probe writes a verdict, so a slow older probe (or a Doctor
run started for an earlier degradation) can no longer reopen an incident the
gateway already recovered from; a superseded probe leaves one
`[watchdog] probe #N (<source>) superseded …` console line and nothing else.

**Read the two status fields first.** `GET /api/watchdog/status` carries
`readinessProbe` (how the last `/readyz` read went: `ok | unconfigured |
unsupported | unavailable | timeout | malformed`) and `readinessStatus` (what
the body said: `started | starting | draining`). With `readiness` they
separate five situations that used to all read as "not ready" or "unknown":

| `readiness` | `readinessProbe` | `readinessStatus` | Meaning | Timeline / card |
|---|---|---|---|---|
| `unknown` | `unconfigured`, `unsupported` (404/405/501) or `null` | — | `/readyz` was not consulted, or this gateway does not serve it. Recovery is decided from `/health` alone; nothing is logged. | plain "up" |
| `not_ready` | `ok` | `starting` or `draining` | **Transitional** — the gateway itself says it is still coming up (or shutting down). NOT an incident, NOT degraded: no notice, no `degradedReason`; the watchdog re-probes every 5 s (the bootstrap loop, or a single-shot `readiness_recheck` probe outside it) and a pending replacement is not certified yet. Bounded by the ready budget (`GATEWAY_RESTART_READY_TIMEOUT`, default 300 s): past it the same body becomes a real not-ready with `readinessReason: "starting did not complete within 300s"`. A liveness flap in the middle of the phase neither restarts that budget nor lets the next `/readyz` probe error announce recovery (the hold below keeps this row's flavour: health stays healthy, the 5 s cadence continues). An explicit `ready: true` beside such a status is not transitional — it is ready, and the status is telemetry only. | "up, still starting" / "up, draining"; card reason "Up — channels still starting." / "Up — draining." |
| `not_ready` | `ok` | `started` or `null` | **Real not-ready** — `/readyz` names failing components or says `ready: false`. This is the incident described above; `readinessReason` names the components. The detached Doctor may add ONE `readiness_advisory` row ("doctor: <checkId> (<severity>)") when OpenClaw's Doctor reports a runtime secret failure (e.g. `gateway.probe_auth_secretref_unavailable`) — evidence, never a trigger; it runs at most once per failing-component key per 10 min and at most once per 2 min per gateway generation regardless of key, so neither a flapping `/readyz` nor rotating component names can spawn a Doctor on every transition. | "up, not ready"; Running with issues |
| `not_ready` (or `unknown` right after a liveness flap) | `unavailable`, `timeout` or `malformed` | last value | **Probe error while not ready — recovery held.** The last `/readyz` CONSUMED in this gateway generation said not ready — the open degradation episode, which survives a liveness flap (a failed `/health` in between resets `readiness` to `unknown` but not the episode) and ends only with a ready body, a fail-open or a gateway generation change (a relaunch starts a new episode); or a `starting` / `draining` body still inside its budget, whose clock survives a flap the same way (that hold keeps health healthy and the 5 s cadence instead of degrading) — and this one could not be read (connection refused, 5 s timeout, unparseable body). The watchdog does NOT assume recovery: the incident stays open, health stays degraded and the 5→30 s retry ladder keeps probing; one `readiness_probe_error {kind}` row per kind transition (5-min floor per kind; the floor survives a liveness flap and resets with the gateway generation). Bounded by the same ready budget, after which it fails open with `readiness_probe_error {kind, recoveryAssumed: true, heldMs}`, readiness becomes `unknown` and the degradation episode is closed (`readiness_degraded ok {recovered, assumed, kind}`) — the same components afterwards open a new incident. The recovery notice then reads "🟢 Gateway running again — readiness unverified" (a ready body would have given the plain notice). | "up, readiness probe <kind>" |
| `unknown` | `unavailable`, `timeout` or `malformed` | — | Probe error with NO open degradation episode in this gateway generation (a fresh or relaunched gateway, or one whose last consumed `/readyz` was ready): fails open as before — one `readiness_probe_error` row, recovery is not blocked. | plain "up" |

**Why it happens:** a channel token that fails auth, a plugin whose
provider is unreachable, a secrets backend that is slow to answer (a
gateway STARTS degraded instead of refusing when a SecretRef cannot be
resolved — the `readiness_advisory` row names the finding). Upstream keeps
serving the rest of the gateway meanwhile, which is why the port and
`/health` look fine. A `starting` body that persists after a relaunch
usually means a slow plugin or channel init; a `draining` body means
OpenClaw is shutting the gateway down (a restart it requested, or an
operator stop) and a relaunch will follow.

**Next steps:** read `readinessReason`, `readinessProbe` and
`readinessStatus` on `GET /api/watchdog/status` (or the gateway card's reason
line) and check the named component in the gateway log; a `readiness_advisory`
row in the incident timeline points at the Doctor finding (`checkId`,
severity, a sanitized message). The incident closes on its own on the first
probe where `/readyz` is green again — that tick emits the normal recovery
row and notice. While the timeline says "up, readiness probe unavailable" or
"… timeout", check that the gateway's `/readyz` URL is reachable from
AlphaClaw (auth, port, TLS) — the hold releases the moment one `/readyz` is
read, whatever it says. Event-loop pressure rows alone ("event loop under
pressure: event loop delay") are a load signal, not a readiness failure:
check recent gateway restarts and workspace size ([Setup and Deployment](setup-and-deployment.md#deploy-on-render-recommended) "Health checks" ops
note).

## Control UI shows "Styles failed to load"

**What it means:** the OpenClaw Control UI (the dashboard AlphaClaw opens at
`/openclaw`) shows the banner *"Styles failed to load, so the page may look
broken"* with a Reload button, and text renders in system fonts. Upstream
shows it when a `<link rel="stylesheet">` fired an `error` event before the
page finished loading, or when the entry stylesheet's sentinel
(`--openclaw-css-ok`) is missing at `load`. It tries one automatic reload per
build first, which is the flash-reload users see before the banner.

**Why it happens:** before v0.9.83 AlphaClaw mounted the gateway's
ROOT-served UI under `/openclaw` by stripping the prefix off every proxied
request. The gateway therefore stamped an empty base path into the page
(`<html data-openclaw-control-ui-base-path="">`) and the UI — which resolves
every resource URL from that attribute, not from the page URL — fetched its
fonts, themes, `sw.js`, bootstrap config and avatars from AlphaClaw's root,
where they 404'd. The font stylesheet's `error` event is what trips the
banner. Since v0.9.83 `ensureGatewayProxyConfig` writes
`gateway.controlUi.basePath: "/openclaw"` into `openclaw.json` at boot, the
proxy forwards `/openclaw*` verbatim, and the gateway restarts itself when
the key lands (OpenClaw's default `gateway.reload.mode: "hybrid"`).

**How to check:**

- `curl -I -b 'setup_token=…' https://<alphaclaw>/openclaw/fonts/instrument-sans.css`
  answers `200` with `content-type: text/css`. A `404` means the gateway is
  still serving the UI from its root; a `302 /login.html` means the cookie
  is missing.
- `GET /openclaw/` (with the cookie) returns HTML whose `<html>` tag carries
  `data-openclaw-control-ui-base-path="/openclaw"`. The gateway stamps this,
  not AlphaClaw — an empty value means the gateway has not picked up the key.
- The boot log has `[alphaclaw] control_ui_mount=basepath basePath=/openclaw`
  (or `control_ui_mount=legacy basePath=(removed)` under the kill switch).
- `openclaw.json` has `gateway.controlUi.basePath: "/openclaw"`.

**Next steps:** if the key is in `openclaw.json` but the page is still
stamped with an empty base path, the gateway has not restarted since the key
was written — an externally supervised gateway (systemd, a manual `openclaw
gateway run`) with hot reload off is the usual case. Restart it once; the
managed child is restarted by AlphaClaw.

An expired AlphaClaw session behaves differently for resources and documents
on purpose: a Control UI resource (font, chunk, theme, `sw.js`, bootstrap
config, avatar, `/assets/*`) gets `401 {"error":"Unauthorized"}`, while a
document navigation (and the UI's `HEAD` recovery probe) still gets the
`302 /login.html` redirect. A Control UI service worker installed by an older
pin cached any `ok` response under the requested URL — a redirected 200 login
page for a font would be served for that font forever, even after logging in
(the 2026.10.2 worker no longer caches redirects or HTML) — and a
browser refuses HTML as a stylesheet, which is the same banner by another
route. So a font `401` on an expired session is expected; reload the page
and log in.

**Kill switch:** `ALPHACLAW_CONTROL_UI_MOUNT=legacy` in the deployment
environment (never `.env`; read at process start) restores the pre-0.9.83
prefix-strip mount: boot removes the managed `gateway.controlUi.basePath`,
the gateway restarts in root mode and the proxy strips the prefix again (the
banner returns — that is the known legacy state). A plain code revert is NOT
enough: old AlphaClaw strips `/openclaw/x` to `/x`, which a gateway still in
base-path mode does not recognise as a Control UI path and answers `404` —
the whole dashboard disappears. Set the switch, or also delete the key from
`openclaw.json` and restart the gateway.

## Another process owns the state directory

**What it means:** a gateway AlphaClaw launched exited with code 1 and its
stderr carried OpenClaw's ownership wording. Since v0.9.75 the watchdog
classifies that exit (`classifyOwnershipConflict`, pattern verified against
2026.7.1-2 and 2026.9.1-beta.1) instead of booking a crash, and corroborates
it with an incumbent probe. Two cases:

- **Gateway conflict** (`gateway_conflict`: "another gateway instance is
  already listening", "gateway already running (pid N)", "failed to acquire
  gateway lock at", "owns state-lifecycle", "existing gateway did not become
  healthy"). If the incumbent on the port answers `/health`, the contender's
  exit is benign (`incumbentConflict: true` row, no crash count, no "went
  down" notice) and the incumbent's identity is adopted (`servingPid`,
  `supervisionMode: "adopted"`). If nothing healthy answers, the watchdog goes
  `degraded` with `degradedReason: gateway_conflict_unhealthy`, opens an
  incident and sends one notice ("🔴 Another gateway (pid N) holds the state
  directory but is not healthy — not relaunching into the conflict"). The
  holder then gets a cold-boot grace (`GATEWAY_RESTART_READY_TIMEOUT`, the
  same budget a relaunch gets to become ready; `incumbentGraceUntil` in the
  status, one `repair/<source>/skipped {incumbent_startup_grace}` row) —
  OpenClaw takes the lock before `/health` is green, and a cold boot can run
  minutes. If it is still not healthy after that, repair treats it as the
  problem: after the sustained-failure gate it runs `doctor --fix`,
  re-probes the port (a holder that answers healthy by then is adopted, not
  stopped) and replaces a still-unhealthy holder through the verified
  cold-restart path (`intent: "replace"`, the same stop ladder → `gateway
  run` → `/readyz` wait that manual restarts use, with the `stop_failed` /
  `stop_refused` classes above). A failed stop counts as a repair attempt
  and the automatic ladder waits for a recovery before trying again —
  if you stop the wedged gateway yourself (the notice names its pid), the
  watchdog sees there is nothing left to replace and relaunches on its next
  probe (`repair/<source>/ok {latchLifted: true}`); the grace ends early the
  same way when the holder is gone.
- **State-writer conflict** (`state_writer_conflict`: "state directory is
  locked by <role> (pid N)", "another embedded OpenClaw state writer is
  active", "failed to acquire gateway state ownership"). The holder is not a
  gateway — an embedded agent, a backup, a migration — so neither Doctor nor
  a cold restart can free it. The watchdog goes `degraded` with
  `degradedReason: state_writer_conflict`, notifies once ("🟡 Another
  OpenClaw process (<role>, pid N) holds the state directory — the gateway
  will be relaunched once it releases") and relaunches on the crash-restart
  backoff ladder only; it never runs `doctor --fix` or the stop ladder for
  this case.

**Why it happens:** OpenClaw acquires the state-ownership lock BEFORE the
port bind, so a losing contender emits lock wording, never `EADDRINUSE` —
the port-only duplicate-launch detector could not see it. Typical triggers:
an externally supervised gateway (systemd, a manual `openclaw gateway run`),
a backup or migration running under a different uid, or two AlphaClaw
containers sharing one volume.

**Next steps:** the ledger row carries the classification, pid and role
(stderr stays in the row, out of the notification). Find the holder
(`ps -o pid,ppid,cmd -p <pid>`; the evidence also lists live openclaw
processes), stop it if it should not be there, and the next degraded retry or
backoff relaunch recovers. Upstream does not name the coordinator holder
itself (TODOS "File the two upstream openclaw reports").

## Repair skipped: lease expired

**What it means:** a ledger row `repair/<source>/skipped` or
`restart/<source>/skipped` with `reason: "lease_expired"` (launch detail
`lease_expired` when the abort happened immediately before the spawn). The
lifecycle-lock hold that the repair, crash relaunch, medic or config-change
retry was running under expired — or was force-released — while `doctor
--fix` or a ready-wait was still in flight, and by the time the holder
reached its launch step another operation (a user restart, boot) had taken
the lock. Since v0.9.75 the holder asks the lock whether it
still owns it (`release.isValid()`) after every await and immediately before
every spawn, and when it does not it books this row and stops: nothing is
launched, lifecycle, repair attempts and crash timestamps are untouched, and
the successor's operation proceeds alone. Before this change the expired
holder would have launched a second gateway into the successor's restart.

**Why it happens:** the repair hold is leased at the Doctor ceiling plus the
restart budget (about 20 minutes by default: the 10-minute `doctor --fix`
ceiling plus the ~10.5-minute restart operation budget derived from
`GATEWAY_RESTART_READY_TIMEOUT`), so expiry during a repair should be
rare; the common cause is a very slow `doctor --fix` (plugin preflight
against an unreachable registry) coinciding with a manual restart. The work already underway is not cancelled — a Doctor that
outlives its lease still finishes writing `openclaw.json` (cancellation
signals into the Doctor runner are a TODOS item).

**Next steps:** nothing to repair — the row is informational. Check the
operation that took the lock (the Health page's operation badge or
`GET /api/watchdog/status`), and if the gateway is still down after it
finishes, the next degraded probe re-arms repair normally. If the rows
recur, raise `GATEWAY_RESTART_READY_TIMEOUT` (the restart budget half of the
lease) or look at why Doctor is slow.

## Gateway prelaunch hook

**What it means:** `ALPHACLAW_GATEWAY_PRELAUNCH_HOOK=<absolute path>`
(deployment env only) runs an operator-installed executable before **every**
gateway launch and aborts the launch when the hook is refused or fails
(`GatewayPrelaunchHookError`, codes such as `not_root_owned`, `in_tree`,
`symlink`, `writable_by_others`, `nonzero_exit`, `timeout`). The watchdog records a
`prelaunch_hook` event, an important notification is sent, and the gateway
stays down with `degradedReason: prelaunch_hook_failed` until the next
successful launch.

**Requirements the check enforces:** absolute path; realpath outside the
AlphaClaw root and the OpenClaw state dir; regular file owned by `uid 0`
(the deployed agent shares AlphaClaw's uid, so owner=self proves nothing);
execute bit set; not group- or world-writable; no symlink (`O_NOFOLLOW`);
executed by inode (`/proc/<pid>/fd/<fd>` on Linux — the AlphaClaw parent's
pid, not `/proc/self`, which fails with ENOENT for `#!` scripts; elsewhere
the realpath is re-checked against the inspected inode) with a minimal env
(a fixed system `PATH` of `/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`
— never AlphaClaw's own — plus `HOME`, `OPENCLAW_STATE_DIR`,
`OPENCLAW_CONFIG_PATH`, `ALPHACLAW_ROOT_DIR`; never gateway secrets);
120 s budget.

**Next steps:** read the hook's stdout/stderr in the AlphaClaw process log,
fix the file (`chown 0:0`, `chmod 0755`, move it out of the tree) or the
script, then restart the gateway from the Health page. Unset the variable
to turn the hook off — there is no in-tree fallback path. Full reference:
[Operations — Gateway prelaunch hook](operations.md#gateway-prelaunch-hook).

## OpenClaw from a pinned package

**What it is:** `ALPHACLAW_OPENCLAW_PACKAGES` (deployment env only, never
read from `.env`) lets a deployment run its own build of the exact OpenClaw
version AlphaClaw already runs, for example a build with a fix that is not
released yet. Each entry is `<version>:<absolute path to the .tgz>:<sha256>`,
and entries are separated by commas or newlines:

```
ALPHACLAW_OPENCLAW_PACKAGES=2026.11.4:/data/openclaw-packages/openclaw-2026.11.4-fix.tgz:<64 hex sha256>
```

OpenClaw's npm package does not include the Codex plugin, so a build that
patches it too ships a second package. Name it in the same setting with an
`@openclaw/codex@` prefix and the same version:

```
ALPHACLAW_OPENCLAW_PACKAGES=2026.11.4:/data/openclaw-packages/openclaw-2026.11.4-fix.tgz:<sha256>,@openclaw/codex@2026.11.4:/data/openclaw-packages/openclaw-codex-2026.11.4-fix.tgz:<sha256>
```

An `@openclaw/codex` entry only goes with an OpenClaw entry for the same
version. Keep the files on the data disk, outside the OpenClaw state
directory, and not writable by group or others (`chmod 600`). Entries for other versions are
ignored, so you can stage the build for the next pin before the pin moves.
It never picks a version: the version still comes from `package.json`.

**What AlphaClaw does with it:** at every start, after the "updating" page
holds the port and before anything runs `openclaw`, AlphaClaw checks the
file's sha256, unpacks it beside the image's stock build, and refuses it
unless it has the same version, the same dependencies (extra bundled copies
of declared dependencies are allowed), the same declared database schemas
and a Node.js range that includes the running Node. It then runs the
package's own postinstall and swaps it into `node_modules/openclaw`. Where
the filesystem cannot rename the image's directories (Docker's overlayfs),
the swap copies them instead, which adds a few seconds. On a restart in the
same container it re-checks the file and reuses the tree. With an
`@openclaw/codex` entry it then checks that every file that package ships,
other than its `node_modules` (OpenClaw's installer installs the plugin's
dependencies itself), is byte-identical in `<state dir>/extensions/codex`. The state directory is on
the data disk, so after a redeploy this is only a check; when the plugin is
missing or different, AlphaClaw runs `openclaw plugins install <file> --force
--accept-capabilities` (which fetches the plugin's own dependencies from npm)
and checks again. Before that first install it notes which `@openclaw/codex`
version OpenClaw had installed, if any, so the plugin can be put back later.
Before **every** gateway launch it checks that each file the package (and the
pinned `@openclaw/codex`, if any) shipped is still there and unchanged. Files OpenClaw adds at run time (plugin
installs under `dist/extensions`) don't count.

**When something edits the applied files** (a cron job or startup script
that patches `node_modules/openclaw`, a hand edit), the next launch puts the
verified package back instead of refusing: it checks the file's sha256
again and applies it the same way a start does (same checks, same swap and
crash recovery), in a separate process so the web page keeps answering,
then launches. That takes a few seconds (about 6 s for OpenClaw 2026.11.4's
17,000 files). One important notification a day names the edited files, so
you can find and stop whatever makes the edit; until you do, every launch
undoes it again. A restart checks the package file while the old gateway
still serves and applies the package once that gateway has stopped, so a
missing or wrong file refuses the restart with the old gateway still up.
Only a failed re-apply (the file is missing or wrong, the archive does not
unpack, the postinstall fails) keeps the gateway down, with the reasons
below. While a gateway that will not be stopped still runs from the tree,
the launch refuses with `tree_changed` as before. If you need a local
patch to OpenClaw, put it in the pinned package itself.

**When something is wrong it refuses, it never falls back.** The stock build
is in place (a package applied at an earlier start is swapped back out), the
gateway is not started, the Watchdog shows
`openclaw_package_refused`, and one important notification per reason and
day names the reason, the file and the two ways out. Commands that run
outside the gateway (the boot migration's `doctor --fix`, cron's CLI calls,
the Health page terminal) keep running the stock build while it is refused.

**Check a setting before you deploy it:**

```
alphaclaw openclaw-package check                 # the version this AlphaClaw runs
alphaclaw openclaw-package check --pin 2026.11.5 # an entry staged for the next pin
alphaclaw openclaw-package check --json
```

It reads the file and the archive and changes nothing. It exits 0 when the
entry verifies, 1 when it is refused and 2 on a usage error. For a version
the image has not installed yet it says which checks it could not run
(dependencies and schemas need that version's stock package).

**Next steps by reason:**

- `missing`, `sha_mismatch`, `unsafe_mode`, `not_regular_file`,
  `too_large`: put the right file back at the named path (`chmod 600`).
  AlphaClaw checks the path every minute and restarts itself once the file
  verifies, so no redeploy is needed.
- `no_entry_for_pin`: the pin moved and no entry names the new version.
  Add a build for it, or remove the setting to run the stock build.
- `dependencies_differ`, `schema_differs`, `version_mismatch`,
  `node_unsupported`: the build does not match this image. Rebuild it from
  the same OpenClaw version.
- `postinstall_failed`, `lifecycle_pending`: the package's own postinstall
  failed. Its output is in the AlphaClaw process log.
- `plugin_not_built`: the `@openclaw/codex` file has no built JavaScript
  for an entry its `package.json` names, so it was packed from the source
  folder without running the build first. OpenClaw refuses to install such a
  package ("requires compiled runtime output"), so AlphaClaw refuses it before
  asking, and `alphaclaw openclaw-package check` fails on it too. The detail
  names the entry and the files OpenClaw looks for (for `./index.ts`,
  `./dist/index.js`). Build the plugin, then pack the built package: the
  published layout lists `dist/**` in `files` and names
  `./dist/index.js` in `openclaw.runtimeExtensions`.
- `codex_after_doctor`: the `@openclaw/codex` file verified at start, but
  OpenClaw would not install it because its Doctor has not finished migrating
  its data for this version (2026.11.10 over 2026.11.4 data says "Client
  credentials require backed-up migration custody"). After an upgrade the
  start's Doctor runs first and the launch then installs the plugin by
  itself, so you see this only when Doctor did not complete: fix what stopped
  Doctor (its report names it) and the next launch installs the plugin.
- `plugin_install_failed`, `plugin_mismatch`: the `@openclaw/codex` entry
  could not be installed (the detail carries the last lines OpenClaw printed
  to stderr, where it writes the error, or its stdout when stderr is empty;
  the install needs npm to reach the registry), or its file is not
  `@openclaw/codex` at that version. Each start retries, which also re-applies the OpenClaw package and
  then swaps it back out, a few seconds of work, until the plugin installs.
- `tree_changed`: something changed a file the package shipped after it
  was applied, and a gateway was still running from the tree, so the launch
  could not put the package back. Stop that gateway (or restart the
  container); the next launch applies the package again.
- `reapply_failed`: the launch tried to apply the package again and the
  process doing it failed or ran out of its 10 minutes. Its output is in the
  AlphaClaw process log; the next launch tries again.
- `deferred`: a gateway was already running from the OpenClaw tree when
  AlphaClaw started (an old gateway still draining, or a second
  `alphaclaw start` run by hand against a live install), so nothing was
  changed. OpenClaw renames its gateway process to `openclaw-gateway`, so any
  process with exactly that name counts, whichever install it came from (the Codex plugin is neither installed nor put back while a
  gateway runs). A gateway already running keeps its own checks. Stop the other
  AlphaClaw, or restart the container.
- `restore_failed`: the setting was removed but the stock build could not be
  put back. The gateway stays down until a start restores it; the detail
  names the cause. If the set-aside stock copy is gone, redeploy (a fresh
  image), or on a host install reinstall that OpenClaw version with npm and
  restart AlphaClaw.

To go back to the stock build on purpose, remove
`ALPHACLAW_OPENCLAW_PACKAGES` and redeploy. AlphaClaw puts the image's
build back at the next start and sends one notice saying so. If AlphaClaw
installed a pinned `@openclaw/codex`, it also puts back the version OpenClaw
had before (`openclaw plugins install @openclaw/codex@<version>` from npm), or
uninstalls the plugin if there was none; dropping only the Codex entry does
the same. When it never recorded what was there before (a pin made by
v0.10.307, or OpenClaw could not list its plugins), it reinstalls npm's
release of the pinned version, as long as the last start applied that pin;
otherwise the pinned plugin stays until you run `openclaw plugins install
@openclaw/codex@<version> --force`. If that fails, the notice says so and a start
at least 30 minutes later tries again (each try waits at most 2 minutes for
npm); the gateway still starts. The reinstall trusts npm's own integrity
check for the release; there is no sha pin for it. `alphaclaw
diagnose` shows the setting's entries, the last verdict and the build that
is running (`<version>+<sha prefix>` for a pinned package).

## `alphaclaw diagnose`

The first move on a sick box. `alphaclaw diagnose` (run in the container,
server up or down) prints one markdown bundle of every piece of boot
evidence on the volume: the AlphaClaw version stamp, the last three boot
reports plus the pinned incident report and the last refused start, with
their verdicts; the **OpenClaw** section; a fresh pidfile decision; every
state DB's `user_version` against the installed build's supported schema;
the last three incidents with their classified `cause`; the restart-operation
record; `gateway-state.json`; the backups directory; and the boot-spine lines
of `process.log`. Each section is stamped `live` (computed in this process),
`disk` (read from the volume) or `unavailable` with the reason, so a corrupt
file never hides the rest, and the bundle is secret-redacted before it is
printed. `--json` prints the same bundle as one JSON line. It creates nothing
on the volume.

The **OpenClaw** section and the boot report's bin phase carry the version
facts:

- `pinnedVersion` / `declaredPin` — the `openclaw` version in AlphaClaw's
  `package.json`, the only version AlphaClaw runs.
- `installedVersion` / `installedAtBoot` — the build actually in
  `node_modules/openclaw`.
- `installedDiverged` — `true` when the two differ. Unless the deployment holds
  that version on purpose (`heldVersion` below), it means the image did not
  install the pin (a broken or stale install), never a version choice. It
  also latches `versionMismatch` on `GET /api/watchdog/status`, opens a
  `version_mismatch` incident, prefixes notifications with
  `⚠️ Version mismatch: running <r>, expected <e>` and puts
  `installed_not_expected` in the boot verdict. Redeploy the AlphaClaw image
  (or rerun its `npm install`) so the pinned build is installed.
- `heldVersion` — the exact `overrides.openclaw` in the app's own
  `package.json` (see [Operations — OpenClaw Version](operations.md#openclaw-version), "Holding an older OpenClaw on purpose"), or
  `null`. When `installedVersion` is that hold, older than the pin and no older
  than 2026.10.9, the install is held: `installedDiverged` stays `true`, but the
  boot verdict is `consistent`, no incident opens and nobody is notified, and
  the **OpenClaw** section says `held by this deployment on purpose`. A hold that
  does not cover the install is still a mismatch, and the Doctor card says why
  (a different version installed, older than 2026.10.9, or newer than the pin).
- `bootMigration` — the boot migration record (`completedForVersion`, `at`):
  the version the once-per-pin `doctor --fix` last completed for. A record
  older than `installedVersion` means the boot migration failed or has not run
  yet.
- `retiredChannel` — the retired in-app version switch this box had
  (`previous: { channel, version, sha }`, `retiredAt`, `notifiedAt`), or
  `null`. See [Box was on the removed beta/dev channel](#box-was-on-the-removed-betadev-channel).

The running server serves the same bundle at `GET /api/diagnose` (JSON
envelope `{ ok, bundle }`; `?format=text` for the markdown) with the live
watchdog status and incident rows the CLI cannot see; the agent-admin op is
`watchdog.diagnose` (tier `safe`). Paste the markdown into the incident. A
`current boot verdict` other than `consistent` names the inconsistency
(`installed_not_expected`, `state_schema_too_new`, `agent_schema_too_new`,
`state_db_unreadable`, `legacy_exec_approvals_present`,
`pidfile_contradiction`). Exit 0 and API `ok: true` mean the bundle was
collected, not that the gateway recovered.

### First five minutes after a deploy

1. `alphaclaw diagnose` prints a `current boot verdict` of `consistent`.
2. `<root>/.openclaw/.alphaclaw/alphaclaw-server.pid` has `format: 2` (the
   legacy claim converged, or the new process wrote its own record).
3. `<root>/.openclaw/.alphaclaw/alphaclaw-version.json` names the AlphaClaw
   version you just deployed.
4. The **OpenClaw** section shows `installedDiverged: false` (or a deliberate
   hold: `held by this deployment on purpose`) and a
   `bootMigration.completedForVersion` equal to the installed version.
5. The watchdog phase is healthy and the incidents timeline shows this
   boot's `boot` event with its verdict.

## Auto-repair paused

**What it means:** the watchdog stopped relaunching and repairing on its own
because doing so was provably useless: either (a) a crash was classified with
a version-family cause AND corroborated on disk, and the structural repair
could not fix it (`reason: structural_repair_failed`), or (b) the replacement
child the ladder launched died inside its 60 s launch window twice with the
same crash fingerprint (`replacement_exited_twice`). The structural repair
has one fixable cause: a legacy `exec-approvals.json` is renamed aside
(`rename_exec_approvals`) and the gateway relaunched (`relaunch`). Every other
version-family cause pauses at once with plan step `ladder → no_remedy`,
because the OpenClaw version comes only from the pin and there is no other
build to move to.
It is NOT the crash-loop pause (3 exits in 5 min — `restartAfterCrash`'s
backoff relaunches continue) and NOT the repair budget
(`repair/<source>/skipped {repair_attempts_exhausted}` — Doctor stops,
relaunches continue). The notice (`🔴 Auto-repair paused`) names `Cause:` —
or `Suspected cause:` when nothing on disk corroborated the stderr —
`Running … · Expected …`, `DB schema: state N (running build supports M) ·
agent …`, `Last plan: <rung> → <outcome>` and the remediation. The pause
survives restarts (`auto-repair-pause.json` under the managed dir, keyed by
installed version + fingerprint) so a platform reboot does not replay the
ladder; the incident is `critical`, and the gateway card's `down` reason
reads the same cause.

**Remediation by cause:**

- `state_schema_too_new` / `agent_schema_too_new` — the pinned build is older
  than the schema on disk (a removed beta/dev overlay, or a deploy that moved
  the pin backwards, migrated it). Deploy an AlphaClaw release that pins the
  OpenClaw version that wrote the schema or newer, or restore a backup taken
  before the migration ([Back up now](#back-up-now)).
- `state_schema_migration_failed` — the pinned build refused to migrate the
  state DB. Restore a backup taken before the version change, or deploy a
  newer pin whose migration succeeds.
- `legacy_exec_approvals` — `<openclawDir>/exec-approvals.json` exists on a
  sqlite-era build (2026.8+, issue #23). The rename rung should have handled
  it; if it could not (permissions), move the file aside yourself
  (`exec-approvals.json.stray-<ts>`) and resume.
- `plugin_api_too_old` / `cli_startup_crash` — the installed tree is not the
  pin (`installedDiverged`). Redeploy so the pinned build is installed; if
  the pin itself is the problem, deploy a newer pin or restore a backup.
- Anything under `Suspected cause:` — the classifier matched stderr but no
  independent fact agreed. Treat the stderr as a hint: read the incident's
  crash rows (`cause`, `fingerprint`, `corroborated`) and `alphaclaw
  diagnose`.

**Resuming:** the pause clears by itself when the installed version changes
(a deploy with a new pin) or when a gateway passes the 120 s health hold
(consecutive healthy, identity-clear probes — one green probe is not enough).
`POST /api/watchdog/repair { "force": true }` allows one attempt; the same
fingerprint re-latches. A manual restart does not clear it.
`OPENCLAW_CRASH_CAUSE_LADDER=off` disables the structural ladder and the
pause it creates; classification still records.

## Where the evidence lives

- **Boot reports:** `boot-report.json` under the OpenClaw managed dir
  (`<root>/.openclaw/.alphaclaw/`), rotated to `boot-report.1.json` /
  `boot-report.2.json` by each boot's bin phase — what the bin phase saw
  (`declaredPin`, `installedAtBoot`, `installedDiverged`, `retiredChannel`,
  pidfile decision) and what the server phase recorded (state DB schema,
  config hash, boot migration outcome, `verdict[]`).
  `boot-report-incident.json` pins the first report with a non-empty verdict
  so a restart loop cannot rotate it away. `boot-report-refused.json` holds
  the last start that exited because a live server provably owned the
  directory — written outside the ring so a refused second instance never
  evicts the live server's report.
- **Boot migration record:** `openclaw-boot-migration.json` (same dir) —
  `{ completedForVersion, at }`, the version the once-per-pin
  `doctor --fix` last completed for.
- **Retired channel record:** `openclaw-channel-retired.json` (same dir) —
  present only on boxes that used the removed version switch, beside the
  moved-aside `openclaw-channel-state.json.retired-<ts>`.
- **AlphaClaw version stamp:** `alphaclaw-version.json` (same dir) — the
  AlphaClaw version and commit that booted, first/last boot time, boot count
  and the previous version; the boot banner (`[alphaclaw] AlphaClaw <version>
  …`) is the first line of every boot log.
- **Rescue bundle:** `INCIDENT-<id>.md` in the AlphaClaw-owned Claude Code
  rescue workspace — the inert incident attachment (classified cause,
  versions, fenced stderr lines) a spawned rescue session reads first.
- **Auto-repair pause:** `auto-repair-pause.json` (same managed dir) —
  `{ at, cause, fingerprint, installedVersion, attempts, lastPlan: { rung,
  outcome }, reason }`; present exactly while the pause is latched, re-armed
  at boot for the same installed version, mirrored as
  `GET /api/watchdog/status` `autoRepairPaused`.
- **Backups:** `<root>/backups/openclaw` — the archives **Back up now** wrote
  (also listed in the diagnose bundle's **Backups** section).
- **Watchdog events:** Health page event log (restart causes, doctor
  actions, `notification_partial`, `notification_abandoned`,
  `gateway_restart` (with `code: stop_refused | stop_failed | launch_failed | ready_timeout`; `restart_incumbent` on pre-v0.10.0 records), `prelaunch_hook`, `readiness_degraded`,
  `readiness_probe_error`, `serving_identity_lost`, the
  `restart/<source>/requested` → `ok {verified: true}` pair a verified
  relaunch leaves behind, and the `repair/<source>/skipped` reasons
  `awaiting_sustained_failure`, `incumbent_startup_grace`, `lease_expired`,
  `state_writer_conflict`, `repair_attempts_exhausted` and
  `auto_repair_paused`; `boot` (one row per boot report: verdict, pidfile
  decision, installed vs expected), `crash_cause` (the classifier's
  corroboration follow-up), `version_mismatch`, `auto_repair_paused`, the
  `repair/structural/*` rows with their `plan[]`, `readiness_advisory` (the
  detached Doctor's structured finding on an open readiness incident, `warn`)
  and `event_loop_pressure` (`warn | ok` telemetry — never an incident);
  `crash` rows carry `cause` + `fingerprint`). Older event records may still
  carry retired kinds (`backup_*`, `state_db_quiet`, `launch_compat_gate`,
  `reconcile_installed`, `config_migration_gate`, `channel_rollback`); they
  stay readable.
- **Watchdog status:** `GET /api/watchdog/status` — `readiness` /
  `readinessReason` / `readinessProbe` / `readinessStatus` (see "Gateway is
  up but not ready"), `servingPid` / `servingRootPid` / `supervisionMode`,
  `replacementPending`, `lastRepairVerdict`, `degradedRepairThreshold`,
  `incumbentConflict` (kind, holder pid/role), `incumbentGraceUntil`,
  `versionMismatch` (`{ expected, running, source, detectedAt }` or `null`),
  `autoRepairPaused` and `lastExit.cause`. The repair response
  (`POST /api/watchdog/repair`) carries `ok`, `verdict`, `pending`,
  `replacementPending` and, on `ok: false`, `error` plus an operator
  `message`.
