# OpenClaw Doctor plugin preparation compatibility

OpenClaw issue #203442 affected automatic repair of retired configuration on
OpenClaw `2026.11.12` when an installed npm plugin supplied Doctor contracts.
In `planConfigRepair`, `restoreDoctorConfigEnvRefs` ran outside both the
deferred-plugin migration scope and the setup-preparation scope, which could
throw `PluginSetupPreparationRequiredError` and abort `openclaw doctor --fix`
before the Gateway started.

Upstream OpenClaw #211459 fixed this in OpenClaw `2026.12.3`, so AlphaClaw
intentionally retired the `2026.11.12` entry from `kDoctorCompatEntries` when it
moved the pin to `2026.12.3`. The hook mechanism remains in place (inactive by
default) so future stock OpenClaw regressions can be mitigated without editing
`node_modules`. Deployments using `overrides.openclaw: "2026.11.12"` that
already migrated on `2026.11.12` do not re-run boot Doctor on subsequent
restarts; deployments still performing a fresh `doctor --fix` migration onto a
held stock `2026.11.12` build should complete that migration on AlphaClaw
`v0.10.370` first or drop the hold and upgrade to `2026.12.3`.

When an entry is active in `lib/server/openclaw-doctor-compat.js`, AlphaClaw's
`doctor --fix` runner (`lib/server/doctor-fix-runner.js`) attaches a Node ESM
module hook (`lib/server/openclaw-doctor-hooks.mjs`) only to the
`openclaw doctor --fix` child environment via `NODE_OPTIONS=--import=...` while
preserving any existing `NODE_OPTIONS` flags (and never to `gatewayEnv()` or
the Gateway process). Any Node subprocess spawned by `openclaw doctor` inherits
`NODE_OPTIONS`, where the hook is a no-op for every file except the exact
pinned repair and setup-helper modules inside the armed OpenClaw package root.
The production `--import` path resolves entries exclusively from the frozen
in-code table `kDoctorCompatEntries` (never from environment variables).

Before arming the hook, AlphaClaw resolves the active OpenClaw package (using
symlink-following bounded reads for ancestor consumer manifests and
`readRegularFileBounded` for OpenClaw package metadata and chunks), skips any
custom package marked with `.alphaclaw-package.json` (such as
`ALPHACLAW_OPENCLAW_PACKAGES` overrides), and verifies the exact byte limit and
SHA-256 of both the target repair module and its setup-preparation helper
module against `kDoctorCompatEntries`. Custom, rebuilt, or already-patched
packages — including `ALPHACLAW_OPENCLAW_PACKAGES` builds marked with
`.alphaclaw-package.json` — pass through unmodified with a log note instead of
loading the hook, so any regression affecting custom package builds must be
carried in the custom build itself rather than relying on this shim. When
armed, AlphaClaw logs the active version and package root; the ESM `resolve`
hook pins both the armed repair module and its injected helper import to their
exact canonical paths before symlink resolution, and the `load` hook
re-verifies both paths and SHA-256 digests in memory, failing closed on
redirects or unexpected bytes. It never edits `node_modules`. Remove each entry
once an upstream OpenClaw release ships the fix.

Reference: https://github.com/openclaw/openclaw/issues/203442
