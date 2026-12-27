const { execFileSync, spawnSync } = require("node:child_process");
const { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// Structural guards over the merge-gate CI (which cannot be executed in the
// hermetic suite). They pin the contract the GitHub ruleset binds to — a
// rename that breaks a required check should fail HERE, in the PR that makes
// it, not silently at merge time.
const wf = (name) =>
  readFileSync(
    path.join(__dirname, "..", "..", ".github", "workflows", name),
    "utf8",
  );

describe("ci/merge-gate workflow contract", () => {
  it("ci.yml keeps the required check name 'test (24)', runs Node 26 as a non-blocking lane, and runs the version guard on PRs", () => {
    const ci = wf("ci.yml");
    // The ruleset requires the context "test (24)" (job `test`, node matrix
    // leading with 24 — v0.9.80 moved the runtime floor to Node 24.16 for the
    // OpenClaw 2026.9.3 pin; Node 22 left the matrix). Node 26 is the
    // early-warning lane (fix wave F178 pattern): it must stay non-blocking
    // until the ruleset lists "test (26)" as required.
    expect(ci).toMatch(/job.*\n\s*test:|^\s{2}test:/m);
    // PRs run both Node 24 (required) and Node 26 (non-blocking early-warning
    // lane); pushes to main run only Node 24 (with coverage folded in) so main
    // does not execute the full hermetic suite three times.
    expect(ci).toMatch(
      /node-version:\s*\$\{\{\s*fromJSON\(github\.event_name == 'pull_request' && '\[24, 26\]' \|\| '\[24\]'\)\s*\}\}/,
    );
    expect(ci).not.toMatch(/node-version:.*\b22\b/);
    expect(ci).toMatch(/continue-on-error:\s*\$\{\{\s*matrix\.node-version == 26\s*\}\}/);
    expect(ci).toMatch(/fail-fast:\s*false/);
    expect(ci).toContain("assert-version-advances.mjs");
    expect(ci).toMatch(/if:\s*github\.event_name == 'pull_request' && matrix\.node-version == 24/);
  });

  it("ci.yml runs the suite on macOS as a report-only job that no other job waits for", () => {
    const ci = wf("ci.yml");
    const job = ci.split(/^ {2}test-macos:$/m)[1];
    expect(job).toMatch(/runs-on:\s*macos-latest/);
    expect(job).toMatch(/continue-on-error:\s*true/);
    expect(job).toMatch(/run:\s*npm test$/m);
    expect(ci).not.toMatch(/needs:.*test-macos/);
  });

  it("ci.yml scopes the Install zsh apt-get step to official Ubuntu sources and no sibling workflow runs unscoped apt-get update", () => {
    const ci = wf("ci.yml");
    const step = ci.split("name: Install zsh")[1].split(/\n\s{6}- /)[0];
    expect(step).toContain("/etc/apt/sources.list.d/ubuntu.sources");
    expect(step).toContain("Dir::Etc::sourcelist=");
    expect(step).toContain("-o Dir::Etc::sourceparts=-");
    expect(step).toContain("--no-install-recommends");
    expect(step).toContain("APT::Get::List-Cleanup=0");
    for (const name of ["container-e2e.yml", "live-e2e.yml", "tag-release.yml"]) {
      expect(wf(name), name).not.toMatch(/\bapt-get\s+update\b/);
    }
  });

  it("every live/container workflow runs the Node line AlphaClaw requires", () => {
    // A lane below the floor (lib/node-runtime.js) fails at `npm ci`.
    for (const name of ["container-e2e.yml", "live-e2e.yml"]) {
      const text = wf(name);
      expect(text, name).not.toMatch(/node-version:\s*22\b/);
      expect(text, name).toMatch(/node-version:\s*24\b/);
    }
  });

  it("every setup-node step resolves the newest patch (the runner's cached Node can sit below the pin's floor)", () => {
    for (const name of ["ci.yml", "container-e2e.yml", "live-e2e.yml"]) {
      const text = wf(name);
      const steps = text.split("uses: actions/setup-node").slice(1);
      expect(steps.length, name).toBeGreaterThan(0);
      for (const step of steps) expect(step.split(/\n\s*- /)[0], name).toMatch(/check-latest:\s*true/);
    }
  });

  it("every workflow that runs third-party code holds a read-only token (fix wave F177)", () => {
    for (const name of ["ci.yml", "container-e2e.yml", "live-e2e.yml"]) {
      expect(wf(name), name).toMatch(/^permissions:\n\s+contents: read/m);
    }
  });

  it("container-e2e keeps the always-running 'gate' aggregator and covers the boot-journey paths", () => {
    const c = wf("container-e2e.yml");
    // `gate` is the required context (container-e2e itself is conditionally skipped).
    expect(c).toMatch(/^\s{2}gate:/m);
    expect(c).toMatch(/if:\s*always\(\)/);
    const patternMatch = c.match(/pattern='([^']+)'/);
    expect(patternMatch).toBeTruthy();
    const filterRe = new RegExp(patternMatch[1]);
    // The widened filter must cover every boot, runtime, CLI, plugin, DB,
    // init, self-upgrade, and container surface.
    for (const runtimePath of [
      "lib/server/watchdog.js",
      "lib/server/doctor/service.js",
      "lib/server/routes/auth.js",
      "lib/server.js",
      "lib/server/boot-progress/index.js",
      "lib/server/server-pidfile.js",
      "lib/server/alphaclaw-version.js",
      "lib/server/self-dependency.js",
      "lib/server/init/server-lifecycle.js",
      "lib/server/db/auth/store.js",
      "lib/server/required-plugins.js",
      "lib/plugin/relay-guard/index.js",
      "lib/cli/index.js",
      "lib/scripts/check-node-runtime.js",
      "bin/alphaclaw.js",
      "bin/other-cli.js",
      "lib/public/login.html",
      "lib/public/.npmignore",
      "lib/public/.gitignore",
      ".npmignore",
      ".gitignore",
      "Dockerfile",
      "vitest.config.js",
      ".github/workflows/container-e2e.yml",
    ]) {
      expect(filterRe.test(runtimePath), `expected container-e2e filter to match ${runtimePath}`).toBe(true);
    }
    // Docs, unrelated tests, and bare package.json bumps must not force the heavy tier.
    for (const nonRuntimePath of [
      "README.md",
      "AGENTS.md",
      "CHANGELOG.md",
      "tests/server/watchdog.test.js",
      "package.json",
      "package-lock.json",
    ]) {
      expect(filterRe.test(nonRuntimePath), `expected container-e2e pattern to skip ${nonRuntimePath}`).toBe(false);
    }
    // Pin bumps and runtime dependency/packaging changes are CONTENT-matched on
    // package.json / package-lock.json — never the bare path in pattern='...'.
    expect(c).toMatch(/git diff .*-- package\.json \| grep -qE '\^\[-\+\]\\s\*"openclaw":'/);
    expect(c).toContain("prodLock");
    expect(c).not.toMatch(/pattern='[^']*package\.json/);
  });

  it("container-e2e runs one job per shard-map leg, each with exactly its own files, and covers every container test file once", () => {
    const c = wf("container-e2e.yml");
    const { legs } = JSON.parse(
      readFileSync(path.join(__dirname, "..", "container", "shards.json"), "utf8"),
    );
    const matrixLegs = c.match(/leg:\s*\[([^\]]+)\]/)[1].split(",").map((leg) => leg.trim());
    expect(matrixLegs.sort()).toEqual(Object.keys(legs).sort());
    const sharded = Object.values(legs).flatMap((leg) => leg.files);
    expect(Object.values(legs).every((leg) => leg.files.length > 0)).toBe(true);
    expect(new Set(sharded).size).toBe(sharded.length);
    const containerFiles = readdirSync(path.join(__dirname, "..", "container"))
      .filter((name) => name.endsWith(".test.js"))
      .map((name) => `tests/container/${name}`);
    expect(sharded.sort()).toEqual(containerFiles.sort());
    // Vitest gets the leg's files only: the test:container script's own
    // tests/container argument would select every file in every leg.
    expect(c).toMatch(/npx vitest run --no-file-parallelism \$LEG_FILES/);
    expect(c).not.toMatch(/run:\s*npm run test:container/);
    expect(c).toMatch(/OPENCLAW_CONTAINER_E2E: "1"/);
    expect(c).toMatch(/fail-fast:\s*false/);
    expect(c).toMatch(/upload-artifact[\s\S]*if: always\(\)[\s\S]*name: container-e2e-artifacts-\$\{\{ matrix\.leg \}\}/);
    expect(c).toMatch(/gate:[\s\S]*needs: \[filter, container-e2e\]/);
    // Edits that change what the tier runs also run it.
    expect(c).toContain("vitest\\.config\\.js");
    expect(c).toContain("\\.github/workflows/container-e2e\\.yml");
    expect(c).toMatch(/grep -qE '\^\[-\+\]\\s\*"test:container":'/);
  });

  it("ci.yml uploads the tested tree that .gstack/pregate.json's run profile reads, and ship_lanes_from maps the /ship lanes to it", () => {
    const ci = wf("ci.yml");
    const step = ci.split("name: Record the tested tree")[1].split("if-no-files-found")[0];
    expect(step).toMatch(/if: success\(\) && matrix\.node-version == 24/);
    expect(step).toContain("PR_HEAD_SHA: ${{ github.event.pull_request.head.sha }}");
    expect(step).toContain("node scripts/ci/tested-tree.mjs --out \"$RUNNER_TEMP/tested-tree/tree.json\" test-reports/vitest.json");
    expect(step).toMatch(/upload-artifact@v4\n\s+if: success\(\) && matrix\.node-version == 24\n\s+with:\n\s+name: tested-tree\n\s+path: \$\{\{ runner\.temp \}\}\/tested-tree\/tree\.json/);
    const policy = JSON.parse(readFileSync(path.join(__dirname, "..", "..", ".gstack", "pregate.json"), "utf8"));
    expect(policy.run_profiles["ci/test-24"]).toEqual({ workflow: "ci.yml", events: ["pull_request", "push"], jobs: ["test (24)"], artifact: "tested-tree", os: "Linux" });
    expect(Object.keys(policy.ship_lanes_from).sort()).toEqual(["npm test", "npx vitest run tests/server/guards"]);
    for (const lane of Object.values(policy.ship_lanes_from)) expect(lane.profiles).toEqual(["ci/test-24"]);
  });

  it("ci.yml records a test inventory on every run, publishes main's, guards PRs against the exact base, and covers main", () => {
    const ci = wf("ci.yml");
    expect(ci).toMatch(/^permissions:\n\s+contents: read\n(\s+#.*\n)*\s+actions: read/m);
    expect(ci).toContain("npm test -- --reporter=default --reporter=json --outputFile=test-reports/vitest.json");
    expect(ci).toContain("node scripts/ci/test-inventory.mjs --out test-reports/inventory.json test-reports/vitest.json");
    expect(ci).toMatch(/if: always\(\) && github\.event_name == 'push' && matrix\.node-version == 24[^\n]*\n\s+with:\n\s+name: test-inventory-node24/);
    const guard = ci.split("name: Test inventory guard")[1].split(/\n\s{2}\w/)[0];
    expect(guard).toMatch(/if: github\.event_name == 'pull_request' && matrix\.node-version == 24/);
    expect(guard).toContain("BASE_SHA: ${{ github.event.pull_request.base.sha }}");
    expect(guard).toMatch(/INVENTORY_GUARD: (report|enforce)/);
    expect(guard).toContain("run: bash scripts/ci/inventory-guard.sh");
    // Coverage runs inside test (24) on pushes to main instead of spawning a
    // separate duplicate test job.
    expect(ci).not.toMatch(/^\s{2}coverage:/m);
    expect(ci).toMatch(/if: github\.event_name == 'push' && matrix\.node-version == 24\n\s+run: npm test -- --reporter=default --reporter=json --outputFile=test-reports\/vitest\.json --coverage --coverage\.reportOnFailure=true --coverage\.reporter=json/);
    expect(ci).toMatch(/if: always\(\) && github\.event_name == 'push' && matrix\.node-version == 24\n\s+with:\n\s+name: coverage-node24/);
    expect(readFileSync(path.join(__dirname, "..", "..", "vitest.config.js"), "utf8")).toContain('"tests/setup-inventory.js"');
  });

  it("live-e2e lifts the runner's user-namespace restriction with the heartbeat test's own probe on every leg", () => {
    const live = wf("live-e2e.yml");
    const probeFlags = readFileSync(
      path.join(__dirname, "..", "live", "gateway-stale-heartbeat-relaunch.e2e.test.js"),
      "utf8",
    ).match(/kNamespaceFlags = \[([^\]]+)\]/)[1].match(/"([^"]+)"/g).map((flag) => flag.slice(1, -1));
    expect(live).toMatch(/runs-on:\s*ubuntu-24\.04/);
    expect(live).toContain("sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0");
    expect(live).toContain(`unshare ${probeFlags.join(" ")} true`);
    const probeStep = live.split("name: Allow unprivileged user namespaces")[1].split(/\n\s{6}- /)[0];
    expect(probeStep).not.toMatch(/if:/);
  });

  it("live-e2e runs one job per shard-map leg with exactly its files, the map's browser flag and limits, and a JSON report per leg", async () => {
    const live = wf("live-e2e.yml");
    const { legs } = JSON.parse(readFileSync(path.join(__dirname, "..", "live", "shards.json"), "utf8"));
    const { liveTestFiles, isBrowserFile, legTimeoutMinutes } = await import("../../scripts/ci/balance-live-shards.mjs");
    const matrix = [...live.matchAll(/- leg: (\S+)\n\s+browser: (true|false)\n\s+timeout: (\d+)/g)].map(([, leg, browser, timeout]) => ({
      leg,
      browser: browser === "true",
      timeout: Number(timeout),
    }));
    expect(matrix.map(({ leg }) => leg)).toEqual(Object.keys(legs));
    for (const { leg, browser, timeout } of matrix) {
      expect({ leg, browser, timeout }).toEqual({ leg, browser: legs[leg].browser, timeout: legs[leg].timeoutMinutes });
      expect(timeout).toBeGreaterThanOrEqual(legTimeoutMinutes(legs[leg]));
      expect(legs[leg].files.length).toBeGreaterThan(0);
    }
    expect(live).toMatch(/timeout-minutes: \$\{\{ matrix\.timeout \}\}/);
    const sharded = Object.values(legs).flatMap((leg) => leg.files);
    expect(new Set(sharded).size).toBe(sharded.length);
    expect([...sharded].sort()).toEqual(liveTestFiles());
    const browserLegs = Object.entries(legs).filter(([, leg]) => leg.browser).map(([name]) => name);
    expect(browserLegs).toHaveLength(1);
    const browserFiles = liveTestFiles().filter(isBrowserFile);
    expect(browserFiles.length).toBeGreaterThan(0);
    expect(browserFiles.filter((file) => !legs[browserLegs[0]].files.includes(file))).toEqual([]);
    for (const step of ["name: Resolve pinned Playwright version", "uses: actions/cache@v4", "run: npx playwright install --with-deps chromium"]) {
      const before = live.slice(0, live.indexOf(step)).split(/\n\s{6}- /).pop() + live.slice(live.indexOf(step)).split(/\n\s{6}- /)[0];
      expect(before).toContain("if: matrix.browser");
    }
    expect(live).toMatch(/npx vitest run --no-file-parallelism \$LEG_FILES --reporter=default --reporter=json --outputFile="tests\/live\/artifacts\/report-\$LEG\.json"/);
    expect(live).not.toMatch(/run:\s*npm run test:live/);
    expect(live).toMatch(/OPENCLAW_LIVE_E2E: "1"/);
    expect(live).toContain('run: node scripts/ci/balance-live-shards.mjs --check "$LEG"');
    expect(live).toMatch(/fail-fast:\s*false/);
    expect(live).toMatch(/upload-artifact[\s\S]*if: always\(\)[\s\S]*name: live-artifacts-\$\{\{ matrix\.leg \}\}[\s\S]*path: tests\/live\/artifacts\//);
    // Local runs stay serial and whole.
    const pkg = JSON.parse(readFileSync(path.join(__dirname, "..", "..", "package.json"), "utf8"));
    expect(pkg.scripts["test:live"]).toBe("OPENCLAW_LIVE_E2E=1 vitest run tests/live --no-file-parallelism");
  });

  it("a new push to a pull request cancels its older CI and Container E2E runs, and nothing else is ever cancelled or queued", () => {
    // Keyed on the PR number for a pull request's first attempt and the run id
    // otherwise: a shared per-branch group would queue main pushes behind each
    // other and drop a pending one, losing that commit's test inventory, and a
    // re-run in the PR group could cancel or displace the current head's
    // required checks.
    for (const name of ["ci.yml", "container-e2e.yml", "live-e2e.yml"]) {
      expect(wf(name), name).toMatch(
        /^concurrency:\n\s+group: \$\{\{ github\.workflow \}\}-\$\{\{ github\.run_attempt == 1 && github\.event\.pull_request\.number \|\| github\.run_id \}\}\n\s+cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}$/m,
      );
    }
    for (const name of ["tag-release.yml"]) {
      expect(wf(name), name).not.toMatch(/concurrency:|cancel-in-progress/);
    }
  });

  it("live-e2e triggers on pull requests that bump the OpenClaw pin in package.json or package-lock.json", () => {
    const live = wf("live-e2e.yml");
    expect(live).toMatch(/on:[\s\S]*pull_request:\n\s+branches: \[main\]/);
    expect(live).toMatch(/^\s{2}filter:/m);
    expect(live).toMatch(/git diff .*-- package\.json \| grep -qE '\^\[-\+\]\\s\*"openclaw":'/);
    expect(live).toContain('lock.packages?.["node_modules/openclaw"]');
    expect(live).toMatch(/^\s{2}live:\n\s+needs: filter\n\s+if: needs\.filter\.outputs\.run_live == 'true'/m);
  });

  it("vitest.config.js disables global retries for hermetic and container runs while scoping retries to live E2E", () => {
    const cfg = readFileSync(path.join(__dirname, "..", "..", "vitest.config.js"), "utf8");
    expect(cfg).not.toMatch(/^\s*retry:\s*1\s*,/m);
    expect(cfg).toMatch(/^\s*retry:\s*kLiveE2eEnabled \? 1 : 0\s*,/m);
  });

  it("package.json and package-lock.json deduplicate @modelcontextprotocol/sdk with OpenClaw, resolve brace-expansion >=5.0.12, and keep Express 4", () => {
    const semverGte = (actual, min) => {
      const a = actual.split(".").map(Number);
      const b = min.split(".").map(Number);
      for (let i = 0; i < 3; i++) {
        if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
      }
      return true;
    };
    const pkg = JSON.parse(readFileSync(path.join(__dirname, "..", "..", "package.json"), "utf8"));
    const lock = JSON.parse(readFileSync(path.join(__dirname, "..", "..", "package-lock.json"), "utf8"));
    const pkgs = lock.packages || {};
    const openclawSdkPin = pkgs["node_modules/openclaw"]?.dependencies?.["@modelcontextprotocol/sdk"];
    expect(pkg.dependencies["@modelcontextprotocol/sdk"]).toBe(openclawSdkPin);
    expect(pkgs["node_modules/openclaw/node_modules/@modelcontextprotocol/sdk"]).toBeUndefined();
    expect(pkgs["node_modules/@modelcontextprotocol/sdk"]?.version).toBe(openclawSdkPin);
    expect(semverGte(pkgs["node_modules/brace-expansion"]?.version || "0.0.0", "5.0.12")).toBe(true);
    expect(semverGte(pkgs["node_modules/hono"]?.version || "0.0.0", "4.13.16")).toBe(true);
    expect(semverGte(pkgs["node_modules/@hono/node-server"]?.version || "0.0.0", "2.1.6")).toBe(true);
    expect(semverGte(pkgs["node_modules/cross-spawn"]?.version || "0.0.0", "7.1.0")).toBe(true);
    expect(pkgs["node_modules/express"]?.version?.startsWith("4.")).toBe(true);
  });

  it("container-e2e and live-e2e inline package detectors distinguish version/dev bumps from runtime changes and fail closed on error", () => {
    const extractInlineNode = (yml) => {
      const m = yml.match(/node -e '([\s\S]*?)' \|\| rc=\$\?/);
      expect(m).toBeTruthy();
      return m[1];
    };
    const containerScript = extractInlineNode(wf("container-e2e.yml"));
    const liveScript = extractInlineNode(wf("live-e2e.yml"));
    expect(wf("container-e2e.yml")).toContain('elif [ "$rc" -eq 3 ]; then');
    expect(wf("live-e2e.yml")).toContain('elif [ "$rc" -eq 3 ]; then');

    const cleanGitEnv = (dir, extra = {}) => {
      const env = { ...process.env, ...extra, HOME: dir, GIT_CONFIG_NOSYSTEM: "1" };
      for (const key of Object.keys(env)) {
        if (key.startsWith("GIT_") && key !== "GIT_CONFIG_NOSYSTEM") delete env[key];
      }
      return env;
    };

    const runDetector = (script, baseFiles, headFiles, baseRef = "main") => {
      const dir = mkdtempSync(path.join(os.tmpdir(), "wf-detector-"));
      try {
        const gitEnv = cleanGitEnv(dir);
        const git = (...args) => execFileSync("git", args, { cwd: dir, env: gitEnv, stdio: "pipe" });
        git("init", "-b", "main");
        git("config", "user.email", "test@example.com");
        git("config", "user.name", "Test");
        git("config", "core.hooksPath", "/dev/null");
        for (const [f, content] of Object.entries(baseFiles)) {
          writeFileSync(path.join(dir, f), content);
        }
        git("add", ".");
        git("commit", "-m", "base");
        git("update-ref", "refs/remotes/origin/main", "HEAD");
        for (const [f, content] of Object.entries(headFiles)) {
          writeFileSync(path.join(dir, f), content);
        }
        const res = spawnSync(process.execPath, ["-e", script], {
          cwd: dir,
          env: cleanGitEnv(dir, { BASE_REF: baseRef }),
          encoding: "utf8",
        });
        return res.status;
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    const basePkg = {
      name: "alphaclaw",
      version: "0.10.362",
      dependencies: { express: "^4.22.3", openclaw: "2026.11.11" },
      devDependencies: { vitest: "^4.0.18" },
      scripts: { start: "node bin/alphaclaw.js start", "test:container": "vitest" },
    };
    const baseLock = {
      name: "alphaclaw",
      version: "0.10.362",
      packages: {
        "": { name: "alphaclaw", version: "0.10.362", dependencies: { openclaw: "2026.11.11" } },
        "node_modules/openclaw": { version: "2026.11.11", resolved: "https://example.test/oc-11.tgz", integrity: "sha512-aaa" },
        "node_modules/vitest": { version: "4.0.18", dev: true, resolved: "https://example.test/v.tgz", integrity: "sha512-vvv" },
      },
    };
    const baseFiles = {
      "package.json": JSON.stringify(basePkg, null, 2),
      "package-lock.json": JSON.stringify(baseLock, null, 2),
    };

    // 1. Version-only bump skips both container and live tiers (exit 3)
    const verOnlyFiles = {
      "package.json": JSON.stringify({ ...basePkg, version: "0.10.363" }, null, 2),
      "package-lock.json": JSON.stringify({
        ...baseLock,
        version: "0.10.363",
        packages: { ...baseLock.packages, "": { ...baseLock.packages[""], version: "0.10.363" } },
      }, null, 2),
    };
    expect(runDetector(containerScript, baseFiles, verOnlyFiles)).toBe(3);
    expect(runDetector(liveScript, baseFiles, verOnlyFiles)).toBe(3);

    // 2. Dev-only dependency change skips container and live tiers (exit 3)
    const devOnlyFiles = {
      "package.json": JSON.stringify({ ...basePkg, devDependencies: { vitest: "^4.1.0" } }, null, 2),
      "package-lock.json": JSON.stringify({
        ...baseLock,
        packages: { ...baseLock.packages, "node_modules/vitest": { ...baseLock.packages["node_modules/vitest"], version: "4.1.0" } },
      }, null, 2),
    };
    expect(runDetector(containerScript, baseFiles, devOnlyFiles)).toBe(3);
    expect(runDetector(liveScript, baseFiles, devOnlyFiles)).toBe(3);

    // 3. Production override / lock entry change triggers container (exit 0) but not live (exit 3)
    const prodOverrideFiles = {
      "package.json": JSON.stringify({ ...basePkg, overrides: { "brace-expansion@5": "^5.0.12" } }, null, 2),
      "package-lock.json": JSON.stringify({
        ...baseLock,
        packages: { ...baseLock.packages, "node_modules/brace-expansion": { version: "5.1.2", resolved: "https://example.test/be.tgz", integrity: "sha512-bbb" } },
      }, null, 2),
    };
    expect(runDetector(containerScript, baseFiles, prodOverrideFiles)).toBe(0);
    expect(runDetector(liveScript, baseFiles, prodOverrideFiles)).toBe(3);

    // 4. OpenClaw lockfile update triggers both container and live (exit 0)
    const openclawBumpFiles = {
      "package.json": JSON.stringify(basePkg, null, 2),
      "package-lock.json": JSON.stringify({
        ...baseLock,
        packages: {
          ...baseLock.packages,
          "node_modules/openclaw": { version: "2026.11.12", resolved: "https://example.test/oc-12.tgz", integrity: "sha512-ccc" },
        },
      }, null, 2),
    };
    expect(runDetector(containerScript, baseFiles, openclawBumpFiles)).toBe(0);
    expect(runDetector(liveScript, baseFiles, openclawBumpFiles)).toBe(0);

    // 5. Lifecycle scripts and package entrypoints trigger container (exit 0)
    for (const [label, mutatedPkg] of [
      ["postinstall", { ...basePkg, scripts: { ...basePkg.scripts, postinstall: "npm run build:ui" } }],
      ["install", { ...basePkg, scripts: { ...basePkg.scripts, install: "node setup.js" } }],
      ["build:ui", { ...basePkg, scripts: { ...basePkg.scripts, "build:ui": "node scripts/build-ui.mjs --minify" } }],
      ["main", { ...basePkg, main: "lib/index.js" }],
      ["exports", { ...basePkg, exports: { ".": "./lib/index.js" } }],
    ]) {
      expect(
        runDetector(containerScript, baseFiles, { ...baseFiles, "package.json": JSON.stringify(mutatedPkg, null, 2) }),
        label,
      ).toBe(0);
    }

    // 6. Missing base ref or corrupt JSON fails closed (exit !== 0 && exit !== 3)
    const missingBaseRcContainer = runDetector(containerScript, baseFiles, verOnlyFiles, "nonexistent-branch");
    expect(missingBaseRcContainer).not.toBe(0);
    expect(missingBaseRcContainer).not.toBe(3);
    const corruptRcLive = runDetector(liveScript, baseFiles, { "package-lock.json": "{corrupt" });
    expect(corruptRcLive).not.toBe(0);
    expect(corruptRcLive).not.toBe(3);

    // 7. Neither filter pipes `echo "$changed"` into `grep -qE` (SIGPIPE under pipefail on >64 KB file lists)
    expect(wf("container-e2e.yml")).not.toMatch(/echo "\$changed"\s*\|\s*grep -q/);
    expect(wf("live-e2e.yml")).not.toMatch(/echo "\$changed"\s*\|\s*grep -q/);
    const bigChanged = ["tests/live/example.e2e.test.js", ...Array.from({ length: 4000 }, (_, i) => `docs/filler-${String(i).padStart(5, "0")}.md`)].join("\n");
    const hereRes = spawnSync(
      "bash",
      ["-c", "set -euo pipefail; grep -qE '^(tests/live/|scripts/ci/balance-live-shards\\.mjs)' <<< \"$CHANGED\""],
      { env: { ...process.env, CHANGED: bigChanged }, encoding: "utf8" },
    );
    expect(hereRes.status).toBe(0);
  });

  it("the soak gate stays removed (v0.9.65 owner decision — see AGENTS.md merge-gate section)", () => {
    // soak.yml (v0.9.62) was deleted deliberately, not lost in a refactor.
    // This inverse pin keeps a well-meaning cleanup from resurrecting it and
    // silently re-imposing the 2h RED-until-ripe merge window.
    expect(() => wf("soak.yml")).toThrow(/ENOENT/);
  });

  it("tag-release.yml tags on main push and trips on a duplicate-version collision", () => {
    const t = wf("tag-release.yml");
    expect(t).toMatch(/branches:\s*\[main\]/);
    expect(t).toContain("contents: write");
    expect(t).toContain('git tag "$tag"');
    // The renumber-race tripwire: same tag, different sha → fail.
    expect(t).toMatch(/already exists at .* but this push is/);
  });
});
