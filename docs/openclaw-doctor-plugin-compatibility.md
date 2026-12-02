# OpenClaw Doctor plugin preparation compatibility

OpenClaw issue #203442 affects automatic repair of retired configuration when
an installed npm plugin supplies Doctor contracts. In `planConfigRepair`,
`restoreDoctorConfigEnvRefs` runs outside both the deferred-plugin migration
scope and the setup-preparation scope, which can throw
`PluginSetupPreparationRequiredError` and abort `openclaw doctor --fix` before
the Gateway starts.

AlphaClaw's `doctor --fix` runner (`lib/server/doctor-fix-runner.js`) scopes
a Node ESM module hook (`lib/server/openclaw-doctor-hooks.mjs`) **strictly to
the Doctor child process** via `NODE_OPTIONS=--import=...` while preserving any
existing `NODE_OPTIONS` flags. It wraps that single reference-restoration call
in OpenClaw's existing `withPluginContracts` and `withPreparedPluginSetupRead`
helpers, with a per-plugin cycle guard so a broken plugin contract whose loader
is discarded on initialization fails fast instead of retrying indefinitely.
Upstream source custody, capability checks, error handling, and configuration
migration stay intact; no configuration keys are discarded.

Before arming the hook, AlphaClaw resolves the active OpenClaw package and
checks the target module's filename, helper module, and exact SHA-256 against
the pinned table in `lib/server/openclaw-doctor-compat.js` (currently OpenClaw
`2026.11.12`). Custom or rebuilt packages (such as `ALPHACLAW_OPENCLAW_PACKAGES`
overrides) and already-patched builds miss the stock hash and pass through
cleanly with a log note instead of loading the hook. When armed, the hook
re-verifies the exact SHA-256 in memory and fails closed if the loaded bytes
unexpectedly differ. It never edits `node_modules` and is never applied to
`gatewayEnv()` or the Gateway process. Remove each entry once an upstream
OpenClaw release ships the fix.

Reference: https://github.com/openclaw/openclaw/issues/203442
