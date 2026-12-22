Manages Telegram supergroups and forum topics: bot membership/admin checks, openclaw.json group config, and local topic registry sync (create, rename, route to an agent, tombstone, restore, and discovery sweeps). Gotcha: prefer `alphaclaw telegram topic add` / `topic create` over calling topic endpoints directly. `POST /api/telegram/workspace/reset` is destructive (strips group config and deletes registry entries; `rediscover` clears tombstones). Mutations fail closed (503 on corrupt registry/config).


## Group rules

AlphaClaw's Telegram group rules (Groups page) set one mode per group in OpenClaw config: **Approved** (all members chat; only owners and people trusted with actions get tools), **Trusted people** (only owners and named people are heard), **Silent** (nobody heard; entry kept), **Blocked** (silent, group-guard drops turns, bot leaves and leaves again if re-added). Blocked people are dropped everywhere. Owners (`commands.ownerAllowFrom`, else DM `allowFrom` of every Telegram account) are always allowed and never blocked. Adding someone to the block list needs a known owner id; shrinking or clearing the list does not. Rules bind to the exact chat id (-5297954291 != -1005297954291). External rules read as Custom until converted. These routes are humans only; tell callers to ask their owner on the Groups page.

Edge behavior:

- **Becoming an owner ends a block for good**: AlphaClaw removes new owners from the block list permanently.
- **Owner changes take up to a minute** to reach group-guard (synced at startup, rules writes, and join-watch checks).
- **Damaged rules file:** routes fail closed (`rules_unreadable`); booting over a bad file falls back to `telegram/group-rules.last-good.json`.
- **Join watcher queue** (`telegram/join-watch-pending.json`): failing joins drop after 3 checks; non-list files pause watching.
- **"Test this group"** flags `groupGuard.enforced: false` when group-guard is missing, foreign, or off.
- **Anonymous admins** arrive as GroupAnonymousBot (1087968824), so Trusted mode ignores them (`anonymous_admins` warning).
- **Known limit: a blocked person's messages as context.** OpenClaw filters group context only by group rules, so Approved groups can include them; Trusted mode filters them out.
- Join watcher reads `logging.file` from plain-JSON openclaw.json (JSON5 hides it).

## Errors

Failures on `/api/telegram/groups*` and `/api/telegram/blocked-senders` return RFC 9457 problem bodies with `code`, `fix`, `retry`, and `sideEffects` (none, partial, complete).

### invalid_group_id

Not a numeric Telegram group id (e.g. -1001234567890). Retry: none.

### invalid_input

Missing or invalid field (named in detail). Modes: approved, trusted, silent, blocked; people: numeric user ids. Retry: none.

### payload_too_large

Imported discovery snapshot exceeds the byte, group, or topic limit; export fewer entries and retry. Retry: none.

### humans_only

Only a signed-in person can view or change Telegram group rules. Retry: none.

### telegram_not_configured

Telegram is not set up on this box; connect a bot on Channels first. Retry: none.

### revision_required

Needs the group's current revision in an If-Match header from GET /api/telegram/groups. Retry: after reading the revision.

### revision_mismatch

Rules changed since read; re-read and retry with the new revision. Block-list saves send `blockedSendersRevision` from GET /api/telegram/groups as If-Match on PUT /api/telegram/blocked-senders. Retry: after reading the revision.

### owner_required

No owner Telegram id is configured in `commands.ownerAllowFrom` or DM `allowFrom`. Retry: after the owner ids are set.

### owner_protected

Owners are always allowed and cannot be blocked. Retry: none.

### empty_groups

Save would leave Telegram groups empty, admitting unlisted groups; set entries Silent instead. Retry: none.

### account_policy

Set `groupPolicy` to "allowlist" for this Telegram account in openclaw.json first. Retry: after the policy is fixed.

### custom_config

Group rules were edited outside AlphaClaw; review and retry with `convert: true` (old rules are backed up). Retry: with convert set.

### group_migrated

Basic group migrated to a supergroup; apply the rule to the new supergroup id instead (saving there removes any stale old entry). Retry: none.

### topic_override

Forum topics override group access; retry with `normalizeTopics: true` to clear topic overrides. Retry: with normalizeTopics set.

### message_tool_replies

Group replies use the message tool with cross-context allowed; disable `tools.message.crossContext.allowWithinProvider` or use automatic `visibleReplies`. Retry: after the setting is changed.

### config_invalid

OpenClaw rejected the new group rules; nothing was saved (detail quotes the error). Retry: none.

### validator_unavailable

`openclaw config patch --dry-run` could not run; nothing was saved. Retry: after 10 seconds.

### config_unreadable

Cannot read openclaw.json as plain JSON; nothing was rewritten. Retry: after the file is fixed.

### rules_unreadable

Cannot read `telegram/group-rules.json` as a JSON object; nothing was saved and blocks remain intact. Retry: after the file is fixed.

### config_busy

Another openclaw.json write is in progress; nothing was saved. Retry: after 2 seconds.

### host_consent_failed

The host access policy hook refused or failed; nothing was saved (OpenClaw config and group rules were not changed). Check `ALPHACLAW_TELEGRAM_HOST_CONSENT_HOOK`. Retry: after the host hook is healthy.

### activation_failed

OpenClaw could not activate a change that adds access, so config, state, and host consent were rolled back. A change that only takes access away, or replaces Custom rules, is saved instead and takes effect at the next gateway start. A group that was blocked stays ignored until OpenClaw runs the saved rule. Check gateway health and hot reload. Retry: after the gateway is healthy.

### activation_partly_saved

OpenClaw could not activate a change that both adds and takes away access. The removals were saved and take effect at the next gateway start; nobody got new access. Add it again. Retry: after the gateway is healthy.

### activation_undo_incomplete

As above, but undoing the new access also failed, so it may still be saved here or on the host. Read the groups, check who is listed, and save again. Retry: after reading the groups.

### leave_failed

Group is blocked and silent, but leaving failed; retry the same request or let join-watch retry on re-add. Retry: safe to retry.

### internal_error

Unexpected failure; re-read groups to verify saved state before retrying. Retry: after reading the groups.
