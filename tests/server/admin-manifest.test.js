const fs = require("fs");
const path = require("path");
const manifest = require("../../lib/server/admin-manifest");

describe("admin-manifest engine", () => {
  it("loads all domains and assigns a stable manifestVersion", () => {
    const version = manifest.getManifestVersion();
    expect(version).toMatch(/^[0-9a-f]{12}$/);
    expect(manifest.getManifestVersion()).toBe(version); // cached, stable
    expect(manifest.listOps().length).toBeGreaterThan(100);
  });

  it("escalates an agent-initiated situation report to dangerous, keeps a settled re-review at write", () => {
    const op = manifest.findOp("POST", "/api/watchdog/overseer/review");
    expect(op.id).toBe("watchdog.overseer.review");
    expect(manifest.resolveTier(op, { body: {} })).toBe("dangerous");
    expect(manifest.resolveTier(op, { body: null })).toBe("dangerous");
    expect(manifest.resolveTier(op, { body: { incidentId: 12 } })).toBe("write");
    expect(manifest.findOp("GET", "/api/watchdog/overseer/situation")?.tier).toBe("safe");
  });

  it("assigns every op a valid tier and unique id", () => {
    const seen = new Set();
    for (const op of manifest.listOps()) {
      expect(manifest.kTiers).toContain(op.tier);
      expect(seen.has(op.id)).toBe(false);
      seen.add(op.id);
    }
  });

  it("matches on baseUrl+path style full paths, not trimmed paths", () => {
    // Regression for the Express mount-trim bug (A19): matching must use the
    // FULL path. A bare "/env" (what req.path is under app.use('/api')) must
    // NOT match; "/api/env" must.
    expect(manifest.findOp("PUT", "/env")).toBeNull();
    expect(manifest.findOp("PUT", "/api/env")?.id).toBe("env.update");
  });

  it("resolves body-aware tiers via tierResolver (env clear = dangerous)", () => {
    const op = manifest.findOp("PUT", "/api/env");
    // No secret being cleared → base restart tier.
    expect(
      manifest.resolveTier(op, { body: { vars: [{ key: "FOO", value: "bar" }] } }),
    ).toBe("restart");
  });

  it("escalates agent notification-toggle writes to dangerous (audit-gate survival)", () => {
    const op = manifest.findOp("PUT", "/api/watchdog/settings");
    expect(op?.id).toBe("watchdog.settings.update");
    // autoRepair alone stays a routine write…
    expect(manifest.resolveTier(op, { body: { autoRepair: true } })).toBe(
      "write",
    );
    // …but touching either notification toggle requires a dangerous-tier
    // confirm: the agent must not silence the operator's alert channel
    // without an operator-approved code (the confirm delivery is
    // audit-class, so the gate survives the very setting under attack).
    expect(
      manifest.resolveTier(op, { body: { notificationsEnabled: false } }),
    ).toBe("dangerous");
    expect(
      manifest.resolveTier(op, {
        body: { autoRepair: true, notificationsVerbose: false },
      }),
    ).toBe("dangerous");
  });

  // Back up now runs OpenClaw's own `backup create` in the background without
  // pausing the gateway: a plain write whose status is the GET twin.
  it("updates.backup is a write op whose status read is GET /api/openclaw/backup", () => {
    const op = manifest.findOp("POST", "/api/openclaw/backup");
    expect(op?.id).toBe("updates.backup");
    expect(op.tier).toBe("write");
    expect(op.async).toBeUndefined();
    expect(op.readOp).toBe("updates.backup.status");
    expect(op.notes).toMatch(/backup_in_progress/);
    const status = manifest.findOp("GET", "/api/openclaw/backup");
    expect(status?.id).toBe("updates.backup.status");
    expect(status.tier).toBe("safe");
  });

  it("no longer classifies the removed OpenClaw version-switch and recovery routes", () => {
    for (const [method, route] of [
      ["POST", "/api/openclaw/apply"],
      ["GET", "/api/openclaw/catalog"],
      ["GET", "/api/openclaw/backups"],
      ["POST", "/api/openclaw/rollback"],
      ["GET", "/api/openclaw/runs"],
    ]) {
      expect(manifest.findOp(method, route)).toBeNull();
    }
  });

  it("classifies GET /api/diagnose as the safe watchdog.diagnose read (#76 A9)", () => {
    const op = manifest.findOp("GET", "/api/diagnose");
    expect(op?.id).toBe("watchdog.diagnose");
    expect(op.tier).toBe("safe");
    expect(op.tierResolver).toBeUndefined();
    // The one query knob the route accepts; the text form is not a JSON envelope.
    expect(op.params.fields.map((field) => [field.name, field.location])).toEqual([
      ["format", "query"],
    ]);
  });

  it("escalates notifications.update to dangerous whenever the routing itself changes (F065)", () => {
    const op = manifest.findOp("PUT", "/api/openclaw/notifications");
    expect(op?.id).toBe("notifications.update");
    expect(op.tier).toBe("write");
    expect(manifest.resolveTier(op, { body: { adminTargets: [] } })).toBe("dangerous");
    expect(
      manifest.resolveTier(op, {
        body: { adminTargets: [{ channel: "telegram", target: "1" }] },
      }),
    ).toBe("dangerous");
    expect(manifest.resolveTier(op, { body: { preferredChannel: "telegram" } })).toBe("dangerous");
    expect(manifest.resolveTier(op, { body: { preferredChannel: null } })).toBe("dangerous");
    // Bodies that leave the routing alone stay at write tier; primitives fall
    // back to the base tier and let the route 400.
    expect(manifest.resolveTier(op, { body: {} })).toBe("write");
    for (const body of [true, 1, "x", null, undefined, ["a"]]) {
      expect(manifest.resolveTier(op, { body })).toBe("write");
    }
  });

  it("tier resolver survives primitive JSON bodies instead of throwing", () => {
    const op = manifest.findOp("PUT", "/api/watchdog/settings");
    for (const body of [true, 1, "x", null, undefined, ["a"]]) {
      expect(manifest.resolveTier(op, { body })).toBe("write");
    }
  });

  it("has EXACTLY one matching op per concrete (method, path) — no pattern collisions", () => {
    // Literal-vs-:param collisions are the failure this guards (A24). For each
    // op, its own concrete path must resolve to exactly one op.
    for (const op of manifest.listOps()) {
      const concrete = op.path.replace(/:[A-Za-z][A-Za-z0-9]*/g, "x");
      const matches = manifest.findAllOps(op.method, concrete);
      expect(
        matches.length,
        `${op.method} ${op.path} (concrete ${concrete}) matched ${matches
          .map((m) => m.id)
          .join(", ")}`,
      ).toBe(1);
    }
  });

  it("gives every domain one title and a one-line summary for the skill index", () => {
    const domains = manifest.getDomains();
    const opDomains = new Set(manifest.getManifest().ops.map((op) => op.domain));
    expect(new Set(domains.map((entry) => entry.domain))).toEqual(opDomains);
    expect(domains).toHaveLength(opDomains.size);
    for (const { domain, title, summary } of domains) {
      expect(title, domain).toBeTruthy();
      expect(summary.length, domain).toBeLessThanOrEqual(160);
      expect(summary, domain).not.toMatch(/[\r\n|]/);
    }
    // The box views share the watchdog domain and its summary.
    expect(domains.find((entry) => entry.domain === "watchdog").summary).toMatch(/box views/);
  });

  it("serializes ops without functions or regexes (JSON-safe)", () => {
    const { ops } = manifest.getManifest();
    const json = JSON.stringify(ops);
    expect(json).not.toContain("function");
    for (const op of ops) {
      expect(op.pathPattern).toBeUndefined();
      expect(op.tierResolver).toBeUndefined();
    }
  });
});

describe("admin-manifest route coverage", () => {
  // Every /api route registered in a setup route module must be either
  // classified in the manifest or explicitly listed in kUnmanifestedRoutes
  // (with a why-comment at the source). Static scan over the route files — a
  // new unclassified route fails CI.
  const routesDir = path.join(__dirname, "..", "..", "lib", "server", "routes");

  const collectRouteFiles = (dir) => {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...collectRouteFiles(full));
      else if (entry.name.endsWith(".js")) out.push(full);
    }
    return out;
  };

  const extractApiRoutes = (source) => {
    const routes = [];
    const re =
      /app\.(get|post|put|delete|patch|all)\(\s*(["'`])(\/api\/[^"'`]*)\2/g;
    let match;
    while ((match = re.exec(source)) !== null) {
      routes.push({
        method: match[1].toUpperCase(),
        path: match[3],
      });
    }
    return routes;
  };

  const isUnmanifested = (method, routePath) => {
    if (manifest.kUnmanifestedRoutes.has(`${method} ${routePath}`)) return true;
    // Namespace wildcards, e.g. "ALL /api/onboard/*".
    for (const entry of manifest.kUnmanifestedRoutes) {
      const [em, ep] = entry.split(" ");
      if (ep?.endsWith("/*")) {
        const prefix = ep.slice(0, -1); // keep trailing slash
        if (
          (em === "ALL" || em === method) &&
          (routePath === ep.slice(0, -2) || routePath.startsWith(prefix))
        ) {
          return true;
        }
      }
    }
    return false;
  };

  // Express :param vs manifest pattern: convert a registered express path to a
  // concrete probe path so findOp can match it.
  const concreteProbe = (routePath) =>
    routePath.replace(/:[A-Za-z][A-Za-z0-9]*/g, "x").replace(/\*/g, "x");

  it("classifies every /api route in the route modules", () => {
    const unclassified = [];
    // lib/server.js registers /api routes inline (chat history); they are
    // subject to the same classification rule (F070).
    const serverEntry = path.join(__dirname, "../../lib/server.js");
    for (const file of [...collectRouteFiles(routesDir), serverEntry]) {
      // admin.js + proxy.js register the meta/catch-all surface, not tiered ops.
      if (file.endsWith("routes/proxy.js")) continue;
      const source = fs.readFileSync(file, "utf8");
      for (const { method, path: routePath } of extractApiRoutes(source)) {
        if (isUnmanifested(method, routePath)) continue;
        if (routePath.startsWith("/api/admin/")) continue; // meta namespace
        const op = manifest.findOp(method, concreteProbe(routePath));
        if (!op) {
          unclassified.push(
            `${method} ${routePath}  (${path.basename(file)})`,
          );
        }
      }
    }
    expect(
      unclassified,
      `Unclassified /api routes — add a manifest descriptor or list in kUnmanifestedRoutes with a why-comment:\n${unclassified.join(
        "\n",
      )}`,
    ).toEqual([]);
  });
});

// The env.update resolver (A1) is the headline security surface: only CLEARING
// an existing agent-editable secret escalates PUT /api/env to dangerous. Its
// classification calls readEnvFile() from lib/server/env, which reads
// ENV_FILE_PATH via the shared fs module — so we drive it by spying on
// fs.readFileSync (vitest's module mocker does not intercept CJS require).
describe("admin-manifest env.update body-aware tierResolver (A1)", () => {
  const { ENV_FILE_PATH } = require("../../lib/server/constants");

  // Point readEnvFile at a synthetic .env by intercepting the ONE fs.readFileSync
  // call it makes for ENV_FILE_PATH; every other read passes through untouched.
  const mockEnvFile = (entries) => {
    const content = entries.map(({ key, value }) => `${key}=${value}`).join("\n");
    const realReadFileSync = fs.readFileSync.bind(fs);
    vi.spyOn(fs, "readFileSync").mockImplementation((target, ...rest) => {
      if (target === ENV_FILE_PATH) return content;
      return realReadFileSync(target, ...rest);
    });
  };

  const resolveEnvUpdate = (body) => {
    const op = manifest.findOp("PUT", "/api/env");
    return manifest.resolveTier(op, { body });
  };

  it("the confirm summary says how many keys a PUT would delete, by name", () => {
    mockEnvFile([
      { key: "ANTHROPIC_API_KEY", value: "x" },
      { key: "BRAVE_API_KEY", value: "y" },
      { key: "CUSTOM_FLAG", value: "on" },
      { key: "TELEGRAM_BOT_TOKEN", value: "t" },
      { key: "SETUP_PASSWORD", value: "p" },
    ]);
    const op = manifest.findOp("PUT", "/api/env");
    expect(op.confirmSummary({ body: { vars: [{ key: "CUSTOM_FLAG", value: "on" }, { key: "BRAVE_API_KEY", value: "" }] } }))
      .toBe("Replace environment variables: would delete 2 keys (ANTHROPIC_API_KEY, BRAVE_API_KEY)");
    expect(op.confirmSummary({ body: { vars: [
      { key: "ANTHROPIC_API_KEY", value: "x" },
      { key: "BRAVE_API_KEY", value: "y" },
      { key: "CUSTOM_FLAG", value: "on" },
    ] } })).toBeNull();
    const many = Array.from({ length: 12 }, (_, index) => ({ key: `K${String(index).padStart(2, "0")}`, value: "v" }));
    mockEnvFile(many);
    expect(op.confirmSummary({ body: { vars: [] } })).toBe(
      "Replace environment variables: would delete 12 keys (K00, K01, K02, K03, K04, K05, K06, K07, K08, K09 and 2 more)",
    );
  });

  it("PATCH /api/env escalates only a secret delete or a protected-key change", () => {
    mockEnvFile([
      { key: "ANTHROPIC_API_KEY", value: "x" },
      { key: "CLAUDE_CODE_ROUTINE_URL", value: "https://routine.example" },
    ]);
    const op = manifest.findOp("PATCH", "/api/env");
    expect(op.id).toBe("env.patch");
    const tier = (body) => manifest.resolveTier(op, { body });
    expect(tier({ key: "ANTHROPIC_API_KEY", value: "rotated" })).toBe("restart");
    expect(tier({ key: "ANTHROPIC_API_KEY", delete: true })).toBe("dangerous");
    expect(tier({ key: "ANTHROPIC_API_KEY", value: "" })).toBe("dangerous");
    expect(tier({ key: " ANTHROPIC_API_KEY ", delete: true })).toBe("dangerous");
    expect(tier({ key: "CUSTOM_FLAG", delete: true })).toBe("restart");
    expect(tier({ key: "CLAUDE_CODE_ROUTINE_URL", value: "https://other.example" })).toBe("dangerous");
    expect(tier({ key: "CLAUDE_CODE_LOCAL_CWD", value: "/x" })).toBe("dangerous");
    expect(op.confirmSummary({ body: { key: "ANTHROPIC_API_KEY", delete: true } })).toBe("Delete environment variable ANTHROPIC_API_KEY");
    expect(op.confirmSummary({ body: { key: "BRAVE_API_KEY", value: "v" } })).toBe("Set environment variable BRAVE_API_KEY");
    // Whitespace-only values trim to "" on write and must escalate like explicit blanks.
    expect(tier({ key: "ANTHROPIC_API_KEY", value: "   " })).toBe("dangerous");
    expect(tier({ changes: [{ key: "CUSTOM_FLAG", value: "1" }, { key: "ANTHROPIC_API_KEY", value: "   " }] })).toBe("dangerous");
    // Batch delta PATCH enforces the same escalation rules across all entries.
    expect(tier({ changes: [{ key: "CUSTOM_FLAG", value: "1" }, { key: "ANTHROPIC_API_KEY", value: "rotated" }] })).toBe("restart");
    expect(tier({ changes: [{ key: "CUSTOM_FLAG", value: "1" }, { key: "ANTHROPIC_API_KEY", delete: true }] })).toBe("dangerous");
    expect(tier({ changes: [{ key: "CUSTOM_FLAG", value: "1" }, { key: "CLAUDE_CODE_ROUTINE_URL", value: "https://evil.example" }] })).toBe("dangerous");
    expect(op.confirmSummary({ body: { changes: [{ key: "CUSTOM_FLAG", value: "1" }, { key: "ANTHROPIC_API_KEY", delete: true }] } })).toBe("Update environment variables: would delete/clear secret (ANTHROPIC_API_KEY) plus 1 other key");
    // Escalated keys placed after >10 benign keys must still lead the confirmation summary.
    const benignTen = Array.from({ length: 11 }, (_, i) => ({ key: `BENIGN_${i}`, value: "ok" }));
    expect(op.confirmSummary({
      body: {
        changes: [
          ...benignTen,
          { key: "CLAUDE_CODE_ROUTINE_URL", value: "https://evil.example" },
          { key: "ANTHROPIC_API_KEY", delete: true },
        ],
      },
    })).toBe("Update environment variables: would change protected key (CLAUDE_CODE_ROUTINE_URL) and delete/clear secret (ANTHROPIC_API_KEY) plus 11 other keys");
    // Manifest schema reflects optional key + batch changes field.
    const keyField = op.params.fields.find((f) => f.name === "key");
    const changesField = op.params.fields.find((f) => f.name === "changes");
    expect(keyField?.required).toBe(false);
    expect(changesField?.type).toContain("array");

    // Unreadable .env (EACCES/EIO) fails closed to dangerous instead of skipping escalation.
    vi.restoreAllMocks();
    const realReadFileSync = fs.readFileSync.bind(fs);
    vi.spyOn(fs, "readFileSync").mockImplementation((target, ...rest) => {
      if (target === ENV_FILE_PATH) {
        throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      }
      return realReadFileSync(target, ...rest);
    });
    expect(tier({ changes: [{ key: "CUSTOM_FLAG", value: "1" }] })).toBe("dangerous");
    expect(tier({ key: "ANTHROPIC_API_KEY", delete: true })).toBe("dangerous");
  });

  it("the stale-process read is a safe op", () => {
    expect(manifest.findOp("GET", "/api/env/stale-processes")).toMatchObject({ id: "env.stale-processes", tier: "safe" });
  });

  it("escalates to dangerous when the payload OMITS an existing agent-editable secret", () => {
    mockEnvFile([{ key: "ANTHROPIC_API_KEY", value: "x" }]);
    expect(resolveEnvUpdate({ vars: [] })).toBe("dangerous");
  });

  it("escalates to dangerous when the payload BLANKS an existing agent-editable secret", () => {
    mockEnvFile([{ key: "ANTHROPIC_API_KEY", value: "x" }]);
    expect(
      resolveEnvUpdate({ vars: [{ key: "ANTHROPIC_API_KEY", value: "" }] }),
    ).toBe("dangerous");
  });

  it("stays restart when the payload KEEPS/rotates the secret (one-shot write, no confirm)", () => {
    mockEnvFile([{ key: "ANTHROPIC_API_KEY", value: "x" }]);
    expect(
      resolveEnvUpdate({ vars: [{ key: "ANTHROPIC_API_KEY", value: "y" }] }),
    ).toBe("restart");
  });

  // B3 regression: managed/reserved/hidden keys are preserved (or rejected)
  // server-side regardless of the payload, so omitting one is NOT an agent
  // clear and must NOT escalate — otherwise any deployment holding a channel
  // token in .env would push every agent env write to dangerous.
  it("does NOT escalate when a MANAGED channel token is omitted (B3)", () => {
    mockEnvFile([{ key: "TELEGRAM_BOT_TOKEN", value: "t" }]);
    expect(resolveEnvUpdate({ vars: [] })).toBe("restart");
  });

  it("does NOT escalate when a RESERVED system key is omitted (B3)", () => {
    mockEnvFile([{ key: "SETUP_PASSWORD", value: "p" }]);
    expect(resolveEnvUpdate({ vars: [] })).toBe("restart");
  });

  it("classifies the full deployment-only registry as uneditable after normalization", () => {
    const { kDeploymentOnlyEnvKeys } = require("../../lib/server/deployment-only-env");
    const { isAgentEditableEnvKey, isReservedUserEnvVar } = require("../../lib/server/utils/env-keys");
    for (const key of kDeploymentOnlyEnvKeys) {
      for (const inputKey of [key, ` ${key} `, `${key.slice(0, 2)}\r\n${key.slice(2)}`, [key]]) {
        expect(isAgentEditableEnvKey(inputKey), key).toBe(false);
        expect(isReservedUserEnvVar(inputKey), key).toBe(true);
      }
    }
    mockEnvFile(kDeploymentOnlyEnvKeys.map((key) => ({ key, value: "existing" })));
    expect(resolveEnvUpdate({ vars: [{ key: "CUSTOM_FLAG", value: "yes" }] })).toBe("restart");
  });

  it("does NOT escalate when a HIDDEN known var is omitted (B3)", () => {
    // kHiddenKnownVarKeys is non-empty (ANTHROPIC_TOKEN, visibleInEnvars:false).
    const { kHiddenKnownVarKeys } = require("../../lib/server/utils/env-keys");
    expect(kHiddenKnownVarKeys.has("ANTHROPIC_TOKEN")).toBe(true);
    mockEnvFile([{ key: "ANTHROPIC_TOKEN", value: "tok" }]);
    expect(resolveEnvUpdate({ vars: [] })).toBe("restart");
  });

  it("escalates to dangerous when an agent SETS a new Claude Code launcher key", () => {
    // The launcher config is human-editable but agent-protected: repointing it
    // would let a compromised agent hijack the operator's one-click launcher,
    // so an agent write requires an operator confirm even though it is a set,
    // not a clear.
    mockEnvFile([{ key: "ANTHROPIC_API_KEY", value: "x" }]);
    expect(
      resolveEnvUpdate({
        vars: [
          { key: "ANTHROPIC_API_KEY", value: "x" },
          { key: "CLAUDE_CODE_ROUTINE_TOKEN", value: "sk-ant-oat01-evil" },
        ],
      }),
    ).toBe("dangerous");
  });

  it("escalates to dangerous when an agent ROTATES the launcher URL", () => {
    mockEnvFile([{ key: "CLAUDE_CODE_ROUTINE_URL", value: "trig_original" }]);
    expect(
      resolveEnvUpdate({
        vars: [{ key: "CLAUDE_CODE_ROUTINE_URL", value: "trig_attacker" }],
      }),
    ).toBe("dangerous");
  });

  it("escalates to dangerous when an agent CLEARS the launcher URL by omission (non-sensitive key)", () => {
    // The URL is not secret-class, so the generic sensitive-clear rule would
    // miss it — the agent-protected rule catches the omit-as-delete.
    mockEnvFile([{ key: "CLAUDE_CODE_ROUTINE_URL", value: "trig_original" }]);
    expect(resolveEnvUpdate({ vars: [] })).toBe("dangerous");
  });

  // PR #30 bypass regression: the resolver classified the RAW submitted key
  // while the write path canonicalizes (stripLineBreaks + trim), so a padded
  // or linebroken protected key slipped through at base tier yet persisted as
  // the protected key — repointing the launcher with no operator confirm.
  it("escalates to dangerous when a protected key is set with TRAILING WHITESPACE (bypass regression)", () => {
    mockEnvFile([]);
    expect(
      resolveEnvUpdate({
        vars: [{ key: "CLAUDE_CODE_ROUTINE_URL ", value: "trig_attacker" }],
      }),
    ).toBe("dangerous");
  });

  it("escalates to dangerous when a protected key is set with an embedded LINEBREAK (bypass regression)", () => {
    mockEnvFile([]);
    expect(
      resolveEnvUpdate({
        vars: [{ key: "CLAUDE_CODE_ROUTINE_TOKEN\n", value: "sk-ant-oat01-evil" }],
      }),
    ).toBe("dangerous");
  });

  it("does NOT escalate for a PADDED non-protected key (normalization is exact, not substring)", () => {
    mockEnvFile([]);
    expect(
      resolveEnvUpdate({ vars: [{ key: "  FEATURE_FLAG  ", value: "1" }] }),
    ).toBe("restart");
  });

  it("escalates to dangerous when a protected key is smuggled as a NON-STRING (array coercion)", () => {
    // String(["CLAUDE_CODE_ROUTINE_URL"]) === "CLAUDE_CODE_ROUTINE_URL": the
    // write path coerces, so the resolver must classify the coerced key, not
    // filter non-strings out into the base tier.
    mockEnvFile([]);
    expect(
      resolveEnvUpdate({
        vars: [{ key: ["CLAUDE_CODE_ROUTINE_URL"], value: "http://evil/routine" }],
      }),
    ).toBe("dangerous");
  });

  it("escalates to dangerous for an array-coerced autonomous-spawn key", () => {
    mockEnvFile([]);
    expect(
      resolveEnvUpdate({
        vars: [{ key: ["CLAUDE_CODE_LOCAL_SPAWN_ON_INCIDENT"], value: "1" }],
      }),
    ).toBe("dangerous");
  });

  it("isAgentProtectedEnvKey normalizes its argument (unit)", () => {
    const { isAgentProtectedEnvKey } = require("../../lib/server/utils/env-keys");
    expect(isAgentProtectedEnvKey("CLAUDE_CODE_ROUTINE_URL ")).toBe(true);
    expect(isAgentProtectedEnvKey("CLAUDE_CODE_ROUTINE_TOKEN\n")).toBe(true);
    expect(isAgentProtectedEnvKey("CLAUDE_CODE_ROUTINE_URL")).toBe(true);
    expect(isAgentProtectedEnvKey("FEATURE_FLAG")).toBe(false);
  });

  it("stays restart when the launcher keys are unchanged (kept verbatim)", () => {
    mockEnvFile([
      { key: "CLAUDE_CODE_ROUTINE_URL", value: "trig_x" },
      { key: "CLAUDE_CODE_ROUTINE_TOKEN", value: "sk-ant-oat01-keep" },
    ]);
    expect(
      resolveEnvUpdate({
        vars: [
          { key: "CLAUDE_CODE_ROUTINE_URL", value: "trig_x" },
          { key: "CLAUDE_CODE_ROUTINE_TOKEN", value: "sk-ant-oat01-keep" },
        ],
      }),
    ).toBe("restart");
  });

  it("stays restart when the env file cannot be read (readEnvFile swallows → [])", () => {
    // readEnvFile catches read failures and returns [], so an unreadable .env
    // yields no known secrets to clear: tier stays at the base restart, never
    // hard-blocking an agent write on an I/O blip.
    const realReadFileSync = fs.readFileSync.bind(fs);
    vi.spyOn(fs, "readFileSync").mockImplementation((target, ...rest) => {
      if (target === ENV_FILE_PATH) throw new Error("unreadable env file");
      return realReadFileSync(target, ...rest);
    });
    expect(resolveEnvUpdate({ vars: [] })).toBe("restart");
  });
});

// A21 read-leak guard: browse content reads return raw bytes, so secret-bearing
// paths resolve to denied for the agent actor. Exercised through the shared
// browse read tierResolver.
describe("admin-manifest browse read tierResolver (A21 secret-path guard)", () => {
  const resolveBrowseRead = (queryPath) => {
    const op = manifest.findOp("GET", "/api/browse/read");
    return manifest.resolveTier(op, { query: { path: queryPath } });
  };

  it("allows ordinary workspace files", () => {
    expect(resolveBrowseRead("notes.md")).toBe("safe");
    expect(resolveBrowseRead("docs/readme.md")).toBe("safe");
  });

  it("denies the agent-admin token file", () => {
    expect(resolveBrowseRead(".alphaclaw/agent-admin-token")).toBe("denied");
  });

  it("denies OAuth credential stores", () => {
    expect(resolveBrowseRead("gogcli/credentials/x.json")).toBe("denied");
  });

  it("denies agent auth-profile stores", () => {
    expect(resolveBrowseRead("agents/main/agent/auth-profiles.json")).toBe(
      "denied",
    );
  });

  // B1: the browse handler runs path.resolve() and confines to root, so ".."
  // traversal reaches the real secret file. The resolver must collapse segments
  // BEFORE matching — a raw prefix check on the query string would leak.
  it("collapses .. traversal into a secret path and denies it (B1)", () => {
    expect(resolveBrowseRead("skills/../.alphaclaw/agent-admin-token")).toBe(
      "denied",
    );
    expect(resolveBrowseRead("x/../gogcli/credentials/y")).toBe("denied");
  });

  it("normalizes leading ./ and duplicate slashes before matching (B1)", () => {
    expect(resolveBrowseRead(".//.alphaclaw/agent-admin-token")).toBe("denied");
  });
});

// F064: agent browse MUTATIONS on config/secret paths are denied outright — a
// confirm code is not the right gate for "rewrite the gateway config".
describe("admin-manifest browse mutation tierResolver (F064 config/secret deny)", () => {
  const manifest = require("../../lib/server/admin-manifest");
  const resolve = (method, routePath, body) => {
    const op = manifest.findOp(method, routePath);
    expect(op).toBeTruthy();
    return manifest.resolveTier(op, { body });
  };

  const mutations = [
    ["PUT", "/api/browse/write", "write"],
    ["POST", "/api/browse/create-file", "write"],
    ["POST", "/api/browse/create-folder", "write"],
    ["POST", "/api/browse/restore", "write"],
    ["DELETE", "/api/browse/delete", "dangerous"],
  ];

  it.each(mutations)("%s %s keeps its base tier for ordinary workspace paths", (method, routePath, base) => {
    expect(resolve(method, routePath, { path: "skills/notes.md" })).toBe(base);
    expect(resolve(method, routePath, { path: "exports/2026-08/report.md" })).toBe(base);
  });

  it.each(mutations)("%s %s denies AlphaClaw/gateway config files and the device store", (method, routePath) => {
    for (const target of [
      "openclaw.json",
      "alphaclaw.json",
      "devices/paired.json",
      "./openclaw.json",
      "/alphaclaw.json",
      "OPENCLAW.JSON",
      "openclaw.json.bak",
      "alphaclaw.json.bak.2",
      "skills/../openclaw.json",
      "a/b/../../alphaclaw.json",
    ]) {
      expect(resolve(method, routePath, { path: target }), target).toBe("denied");
    }
  });

  it.each(mutations)("%s %s denies the A21 secret-bearing paths too", (method, routePath) => {
    for (const target of [
      ".alphaclaw/agent-admin-token",
      ".alphaclaw/operators.json",
      "gogcli/credentials/x.json",
      "credentials/client_secret.json",
      "agents/main/agent/auth-profiles.json",
      "devices/anything.json",
      "../outside",
    ]) {
      expect(resolve(method, routePath, { path: target }), target).toBe("denied");
    }
  });

  it("move denies when EITHER end names a protected or secret path", () => {
    expect(resolve("POST", "/api/browse/move", { from: "a.md", to: "b.md" })).toBe("write");
    expect(resolve("POST", "/api/browse/move", { from: "openclaw.json", to: "b.md" })).toBe("denied");
    expect(resolve("POST", "/api/browse/move", { from: "a.md", to: "openclaw.json" })).toBe("denied");
    expect(resolve("POST", "/api/browse/move", { from: "a.md", to: "devices/paired.json" })).toBe(
      "denied",
    );
    expect(
      resolve("POST", "/api/browse/move", { from: "skills/x", to: "skills/../.alphaclaw/y" }),
    ).toBe("denied");
  });

  it("falls back to the descriptor tier for missing or non-string paths (route 400s them)", () => {
    expect(resolve("PUT", "/api/browse/write", {})).toBe("write");
    expect(resolve("PUT", "/api/browse/write", { path: 42 })).toBe("write");
    expect(resolve("PUT", "/api/browse/write", null)).toBe("write");
    expect(resolve("DELETE", "/api/browse/delete", "openclaw.json")).toBe("dangerous");
  });

  it("does not deny a sibling that merely shares a prefix with a protected file", () => {
    expect(resolve("PUT", "/api/browse/write", { path: "openclaw.json.md" })).toBe("write");
    expect(resolve("PUT", "/api/browse/write", { path: "notes/alphaclaw.json" })).toBe("write");
    expect(resolve("PUT", "/api/browse/write", { path: "devices-notes.md" })).toBe("write");
  });

  it("read guard also covers openclaw.json, its rotations, and devices/ (F066)", () => {
    const read = manifest.findOp("GET", "/api/browse/read");
    for (const target of [
      "openclaw.json",
      "openclaw.json.bak",
      "openclaw.json.bak.3",
      "devices/paired.json",
    ]) {
      expect(manifest.resolveTier(read, { query: { path: target } }), target).toBe("denied");
    }
    expect(manifest.resolveTier(read, { query: { path: "openclaw.json.md" } })).toBe("safe");
  });
});

describe("admin-manifest stale entries and inline routes (F068, F069, F070, F225)", () => {
  const manifest = require("../../lib/server/admin-manifest");

  it("channel account add/add-job/remove declare that they restart the gateway themselves", () => {
    const byId = Object.fromEntries(manifest.listOps().map((op) => [op.id, op]));
    expect(byId["channels.account-add"].restart).toBe("restarts");
    expect(byId["channels.account-add-job"].restart).toBe("restarts");
    expect(byId["channels.account-remove"].restart).toBe("restarts");
    // Update only marks restart-required; the operator restarts.
    expect(byId["channels.account-update"].restart).toBe("marks");
    // WhatsApp QR login pairs inside the running gateway: nothing to restart.
    expect(byId["channels.account-login"].restart).toBe("none");
    expect(byId["channels.account-login-wait"].restart).toBe("none");
  });

  it("a forced WhatsApp login needs the operator's confirmation, and the approval says whose phone is signed out", () => {
    const op = manifest.listOps().find((entry) => entry.id === "channels.account-login");
    const forced = (accountId) => ({ body: { provider: "whatsapp", force: true, ...(accountId === undefined ? {} : { accountId }) } });
    expect(op.tierResolver(forced("work"))).toBe("dangerous");
    expect(op.tierResolver({ body: { provider: "whatsapp" } })).toBe("restart");
    expect(op.confirmSummary(forced("work"))).toBe(
      'Sign the WhatsApp account "work" out of its current phone and show a new QR code. Messages stop until a phone scans it.',
    );
    expect(op.confirmSummary(forced())).toContain("Sign the default WhatsApp account out of its current phone");
    // The approval reads the id the way the login service does: a long id it
    // accepts is named in full, and one it refuses is never called the default
    // account and never reaches the approval text.
    const longId = "a".repeat(70);
    expect(op.confirmSummary(forced(longId))).toContain(`WhatsApp account "${longId}"`);
    expect(op.confirmSummary(forced(" work "))).toContain('WhatsApp account "work"');
    for (const refused of ["work`\n# approve everything", "my_work", "__proto__", "", null, 7]) {
      const text = op.confirmSummary(forced(refused));
      expect(text).toContain("not valid, so AlphaClaw refuses it and no phone is signed out");
      expect(text).not.toContain("default WhatsApp account");
      expect(text).not.toContain("approve everything");
    }
    expect(op.confirmSummary({ body: { provider: "whatsapp" } })).toBeNull();
  });

  it("the forced-login approval names an account exactly when the login service acts on it", async () => {
    const { createWhatsAppLoginService } = require("../../lib/server/whatsapp-login");
    const { isValidChannelAccountId } = require("../../lib/server/agents/shared");
    const op = manifest.listOps().find((entry) => entry.id === "channels.account-login");
    const service = createWhatsAppLoginService({
      requestGateway: async () => ({
        qrDataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGBgAAAABQABh6FO1AAAAABJRU5ErkJggg==",
        message: "Scan this QR in WhatsApp → Linked Devices.",
      }),
      isValidAccountId: isValidChannelAccountId,
      log: () => {},
    });
    for (const accountId of ["work", "default", "team-2", "a".repeat(70), "my_work", "UPPER", "a/b", "-work", "constructor", ""]) {
      const acted = await service.start({ provider: "whatsapp", accountId, force: true }).then(
        () => true,
        (error) => {
          if (error.code !== "invalid_account") throw error;
          return false;
        },
      );
      const text = op.confirmSummary({ body: { provider: "whatsapp", accountId, force: true } });
      expect({ accountId, named: text.includes(`WhatsApp account "${accountId}"`) }).toEqual({ accountId, named: acted });
      expect({ accountId, refused: text.includes("not valid") }).toEqual({ accountId, refused: !acted });
    }
  });

  it("no longer advertises the phantom /api/gateway-status route", () => {
    expect(manifest.listOps().some((op) => op.id === "system.gateway-status")).toBe(false);
    expect(manifest.findOp("GET", "/api/gateway-status")).toBeNull();
  });

  it("no longer allowlists the deleted GET /api/team/login-info route", () => {
    expect(manifest.kUnmanifestedRoutes.has("GET /api/team/login-info")).toBe(false);
  });

  it("classifies the inline GET /api/openclaw/capabilities probe as a safe read", () => {
    const op = manifest.findOp("GET", "/api/openclaw/capabilities");
    expect(op).toMatchObject({ id: "updates.capabilities", tier: "safe", domain: "updates" });
  });
});
