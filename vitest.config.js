import os from "node:os";
import { configDefaults, defineConfig } from "vitest/config";

// tests/live/** drive the REAL pinned OpenClaw CLI and gateway (plus a real
// Chromium and docker for a few suites). They are opt-in:
//   OPENCLAW_LIVE_E2E=1 → `npm run test:live`
// `npm test` stays hermetic and offline.
const kLiveE2eEnabled = process.env.OPENCLAW_LIVE_E2E === "1";

// tests/container/** additionally need a running docker daemon: they build
// the production image from the local checkout and boot the pinned OpenClaw
// in fresh, restarted and self-upgraded containers. Opt-in the same way:
//   OPENCLAW_CONTAINER_E2E=1 → `npm run test:container` (~20-35 min)
const kContainerE2eEnabled = process.env.OPENCLAW_CONTAINER_E2E === "1";

const kCores = os.availableParallelism();
const kMaxWorkersOverride = Number.parseInt(process.env.ALPHACLAW_TEST_MAX_WORKERS ?? "", 10) || 0;

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    include: ["tests/**/*.test.js"],
    exclude: [
      ...configDefaults.exclude,
      ...(kLiveE2eEnabled ? [] : ["tests/live/**"]),
      ...(kContainerE2eEnabled ? [] : ["tests/container/**"]),
    ],
    restoreMocks: true,
    clearMocks: true,
    // Disables HTTP keep-alive: with it on (Node >=19 default), a pooled
    // socket can outlive its supertest server and answer a later test's
    // request bound to a reused ephemeral port — see tests/setup-agent.js.
    // setup-inventory.js records assertion and retry counts into each test's
    // meta for the test inventory (scripts/ci/test-inventory.mjs).
    setupFiles: ["tests/setup-agent.js", "tests/setup-inventory.js"],
    // One private TMPDIR per run, removed at teardown: mkdtemp-heavy tests
    // leaked ~3k directories per full run into the shared /tmp (measured:
    // 139k entries / 7 GB on a dev box). Runs in the main process before any
    // fork spawns, so every worker inherits it — see tests/setup-tmpdir.js.
    globalSetup: ["tests/setup-tmpdir.js", "tests/setup-host-paths-guard.js", "tests/setup-relay-default.js"],
    // Tests that touch the openclaw plugin-sdk pay a >5s dynamic-import cost
    // on first load per worker, which flakes under parallel machine load.
    testTimeout: 30000,
    // One fork per core oversubscribes the machine: fork spawn + transform +
    // import overhead dominates, and the induced load makes time-dependent
    // tests flake (supertest socket hangs, mockResolvedValueOnce queue
    // misalignment — the long-standing "1-3 rotating failures" class).
    // Measured on a 16-core M-series: capped at 6 the suite is 5x faster
    // (30s → 6s) and repeatedly green; at 8 the rotating flakes return; at 16
    // (the default) they hit every other run. Half the cores, clamped 2..6,
    // on machines with more than 4 cores. On 4 cores or fewer (the GitHub
    // runner, Capy agent machines) every core: the suite waits on real git,
    // fs and child processes, so 2 workers left half the CPU idle (4-vCPU
    // VM: 159-164 s at 2 workers, 91-95 s at 4, the same retried and flaky
    // tests at both; ALPH-52).
    // ALPHACLAW_TEST_MAX_WORKERS overrides it, e.g. on a machine several
    // agents share.
    maxWorkers: kMaxWorkersOverride || Math.max(2, Math.min(6, kCores <= 4 ? kCores : Math.floor(kCores / 2))),
    // Hermetic and container tiers run with no global retry (retry: 0) so real
    // timing races surface on PR CI instead of passing silently. Suites that
    // explicitly require a retry declare `{ retry: 1 }` on their describe/test
    // block, and live E2E keeps one retry for real gateway/browser startup jitter.
    retry: kLiveE2eEnabled ? 1 : 0,
  },
});
