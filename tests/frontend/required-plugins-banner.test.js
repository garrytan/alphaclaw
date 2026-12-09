import { describe, expect, it } from "vitest";

const loadHelpers = () => import("../../lib/public/js/components/watchdog-tab/helpers.js");

const heldStatus = (overrides = {}) => ({
  configured: true,
  state: "held",
  hold: {
    missing: [{ id: "guard-a", state: "missing", reason: "entry_file_missing" }, { id: "guard-b", state: "service-failed", error: "boom" }],
    source: "after_start",
    message: "Required plugin not loaded.",
    since: "2026-11-29T12:00:00.000Z",
    nextAutoRetryAt: "2026-11-29T12:30:00.000Z",
    inputsChanged: false,
  },
  attemptInFlight: false,
  ...overrides,
});

describe("required plugins on the Health page", () => {
  it("nothing renders when the list is not configured or the plugins are verified", async () => {
    const { buildRequiredPluginsBannerModel } = await loadHelpers();
    expect(buildRequiredPluginsBannerModel(null)).toBeNull();
    expect(buildRequiredPluginsBannerModel({ configured: false, state: "off" })).toBeNull();
    expect(buildRequiredPluginsBannerModel({ configured: true, state: "verified" })).toBeNull();
    expect(buildRequiredPluginsBannerModel({ configured: true, state: "pending" })).toBeNull();
  });

  it("a hold names each plugin and why in words, offers Retry and Run without it, and says the override ends at the next restart", async () => {
    const { buildRequiredPluginsBannerModel } = await loadHelpers();
    const model = buildRequiredPluginsBannerModel(heldStatus());
    expect(model).toMatchObject({ kind: "held", tone: "danger", canRetry: true, canOverride: true });
    expect(model.title).toBe("Gateway held: required plugins guard-a, guard-b");
    expect(model.body).toContain("guard-a has no entry file on disk");
    expect(model.body).toContain("guard-b loaded but its service failed");
    expect(model.body).not.toContain("boom");
    expect(model.body).toContain("even if nothing changed");
    expect(model.body).toContain("until the next gateway restart");
    expect(model.body).not.toMatch(/entry_file_missing|service-failed/);
  });

  it("a hold whose stop failed never says the gateway is stopped", async () => {
    const { buildRequiredPluginsBannerModel } = await loadHelpers();
    const failed = heldStatus();
    failed.hold.stopFailed = true;
    const model = buildRequiredPluginsBannerModel(failed);
    expect(model.body).toContain("could not stop the gateway");
    expect(model.body).not.toContain("The gateway is stopped");
  });

  it("a retry in flight disables both buttons; changed inputs say AlphaClaw retries on its own", async () => {
    const { buildRequiredPluginsBannerModel } = await loadHelpers();
    expect(buildRequiredPluginsBannerModel(heldStatus({ attemptInFlight: true }))).toMatchObject({ canRetry: false, canOverride: false });
    const changed = heldStatus();
    changed.hold.inputsChanged = true;
    expect(buildRequiredPluginsBannerModel(changed).body).toContain("retries on its own");
  });

  it("the override and the unverified state each get their own warning", async () => {
    const { buildRequiredPluginsBannerModel } = await loadHelpers();
    expect(buildRequiredPluginsBannerModel({ configured: true, state: "overridden", override: { since: "t", ids: ["guard-a"] } })).toMatchObject({
      kind: "overridden",
      body: expect.stringContaining("guard-a"),
      canRetry: false,
    });
    expect(buildRequiredPluginsBannerModel({ configured: true, state: "unverified" })).toMatchObject({
      kind: "unverified",
      body: expect.stringContaining("webhooks answer 503"),
    });
  });

  it("the headline narrates a held gateway as a required plugin, not as the prelaunch hook", async () => {
    const { buildWatchdogNarrative, describeDegradedReason } = await loadHelpers();
    const status = {
      phase: "stopped",
      lifecycle: "stopped",
      degradedReason: "required_plugins_held",
      prelaunchHook: { step: "required_plugins", status: "refused", code: "required_plugins_hold", site: "running", ids: ["guard-a"], message: "Required plugin not loaded: guard-a (not_loaded)." },
    };
    const narrative = buildWatchdogNarrative(status, Date.parse("2026-11-29T12:00:00Z"));
    expect(narrative.headline).toBe("Gateway held: a required plugin is not loaded");
    expect(narrative.detail).toContain("(guard-a)");
    expect(narrative.detail).toContain("Retry");
    expect(narrative.detail).not.toContain("PRELAUNCH_HOOK");
    expect(describeDegradedReason(status)).toBe("A required plugin is not loaded (guard-a), so the gateway is held and no Telegram or webhook turn runs without it.");
  });

  it("renders human-readable guidance for hooks_blocked and diagnostic_error reasons", async () => {
    const { buildRequiredPluginsBannerModel } = await loadHelpers();
    const status = heldStatus();
    status.hold.missing = [
      { id: "guard-a", state: "loaded", reason: "hooks_blocked" },
      { id: "guard-b", state: "loaded", reason: "diagnostic_error" },
    ];
    const model = buildRequiredPluginsBannerModel(status);
    expect(model.body).toContain("guard-a loaded but OpenClaw blocked its hooks");
    expect(model.body).toContain("conversation-access");
    expect(model.body).toContain("guard-b loaded but reported an error");
    expect(model.body).not.toMatch(/hooks_blocked|diagnostic_error/);
  });
});
