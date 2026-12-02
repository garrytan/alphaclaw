# OpenClaw Doctor plugin preparation compatibility

OpenClaw issue #203442 affects automatic repair of retired configuration when
an installed npm plugin supplies Doctor contracts. In `planConfigRepair`,
`restoreDoctorConfigEnvRefs` runs outside both the deferred-plugin migration
scope and the setup-preparation scope, which can throw
`PluginSetupPreparationRequiredError` and abort `openclaw doctor --fix` before
the Gateway starts.

AlphaClaw's `doctor --fix` runner (`lib/server/doctor-fix-runner.js`) attaches
a Node ESM module hook (`lib/server/openclaw-doctor-hooks.mjs`) only to the
`openclaw doctor --fix` child environment via `NODE_OPTIONS=--import=...` while
preserving any existing `NODE_OPTIONS` flags (and never to `gatewayEnv()` or
the Gateway process). Any Node subprocess spawned by `openclaw doctor` inherits
`NODE_OPTIONS`, where the hook is a no-op for every file except the exact
pinned repair and setup-helper modules inside the armed OpenClaw package root.
It wraps that single reference-restoration call in OpenClaw's existing
`withPluginContracts` and `withPreparedPluginSetupRead` helpers, with a
per-plugin cycle guard so a broken plugin contract whose loader is discarded on
initialization fails fast instead of retrying indefinitely. Upstream source
custody, capability checks, error handling, and configuration migration stay
intact; no configuration keys are discarded.

Before arming the hook, AlphaClaw resolves the active OpenClaw package using
bounded regular-file reads (`readRegularFileBounded`), skips any custom package
marked with `.alphaclaw-package.json` (such as `ALPHACLAW_OPENCLAW_PACKAGES`
overrides), and verifies the exact byte limit and SHA-256 of both the target
repair module and its setup-preparation helper module against the pinned table
in `lib/server/openclaw-doctor-compat.js` (currently OpenClaw `2026.11.12`).
Custom, rebuilt, or already-patched packages pass through cleanly with a log
note instead of loading the hook. When armed, AlphaClaw logs the active version
and package root, and the hook re-verifies both SHA-256 digests in memory,
failing closed if the loaded bytes unexpectedly differ. It never edits
`node_modules`. Remove each entry once an upstream OpenClaw release ships the
fix.

Reference: https://github.com/openclaw/openclaw/issues/203442
