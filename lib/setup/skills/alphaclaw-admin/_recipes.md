## Quick Recipes

**Get a key from the person** (a new key, or replacing one they asked to replace; never rotate unasked):
```
alphaclaw admin POST /api/secrets/requests --data '{"name":"ANTHROPIC_API_KEY","reason":"model provider"}'
```
Send them the returned `url` as is and nothing else about the value. When they say it is done, read `alphaclaw admin GET /api/secrets/requests/<id>`: `stores` names the stores and `reach.env` says when it is usable (`gateway_env`: after a gateway restart they choose; offer it, do not restart on your own).

**Check upgrade status:** `alphaclaw admin GET /api/openclaw/channel` (current build/channel) and `GET /api/status --summary`.

**Mute watchdog notifications** (dangerous-tier — silencing the operator's alert channel needs a one-time confirm code): `alphaclaw admin PUT /api/watchdog/settings --data '{"notificationsEnabled":false}' --confirm <code>` (takes effect immediately, no restart). The `notificationsVerbose` toggle escalates the same way; `autoRepair` alone stays write-tier.

**Add a channel account:** `printf '%s' '{...}' | alphaclaw admin POST /api/channels/accounts/jobs --data-stdin` (token-bearing body via stdin) — returns a 202 with an `operationId`; poll `GET /api/operations/<id>/events`. Agent-initiated channel adds/removals save config and queue a deferred idle restart automatically (`restartDeferred: true`, `queueId`) without dropping active conversations — do not also call `POST /api/gateway/restart`.

**Queue a gateway restart after config/env changes** (dangerous-tier; defaults to `when: "idle"`): `alphaclaw admin POST /api/gateway/restart --idempotency-key <key> --confirm <code>`. On timeout or dropped reply, reconcile read-only with `alphaclaw admin GET /api/gateway/restart/requests --idempotency-key <key>` (or `--confirm-id <confirmId>`).
