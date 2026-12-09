import { describe, expect, it } from "vitest";
import {
  applyChannelCreateEvent,
  buildChannelCreateView,
  canHideChannelCreate,
  createChannelCreateOperation,
  describeChannelCreateSummary,
  describeChannelCreateTitle,
  kChannelCreateStatus,
  settleChannelCreateFailure,
  settleChannelCreateSuccess,
} from "../../lib/public/js/components/channels/create-progress/model.js";

// The browser clock starts at kT0; the server's clock runs kSkew ahead of it.
const kT0 = Date.parse("2026-12-09T19:00:00.000Z");
const kSkew = 4000;
const phase = (name, atBrowserMs, extra = {}) => ({
  entry: { event: "phase", data: { phase: name, label: name, at: atBrowserMs + kSkew, ...extra } },
  atBrowserMs,
});
const step = (name, status, atBrowserMs, extra = {}) => ({
  entry: { event: "step", data: { name, label: name, status, at: atBrowserMs + kSkew, ...extra } },
  atBrowserMs,
});
const run = (events, provider = "whatsapp") =>
  events.reduce(
    (operation, { entry, atBrowserMs }) => applyChannelCreateEvent(operation, entry, atBrowserMs),
    createChannelCreateOperation({ provider, name: "WhatsApp", startedAt: kT0 }),
  );
const states = (view) => view.rows.map((row) => row.state);
const row = (view, id) => view.rows.find((entry) => entry.id === id);

const kThroughInstall = [
  phase("saving", kT0 + 100),
  phase("installing", kT0 + 1100, { budgetMs: 120_000 }),
];
const kThroughStop = [
  ...kThroughInstall,
  phase("configuring", kT0 + 25_100, { pluginInstalled: true }),
  phase("restarting", kT0 + 25_300),
  step("preparing_plugins", "done", kT0 + 25_400),
  step("stopping", "running", kT0 + 25_500, { detail: { phase: "asking", graceSeconds: 180 } }),
];
const kThroughReady = [
  ...kThroughStop,
  step("stopping", "done", kT0 + 31_500, { detail: { how: "graceful" } }),
  step("launching", "running", kT0 + 31_600),
  step("launching", "done", kT0 + 33_600),
  step("waiting_ready", "running", kT0 + 33_700, { budgetMs: 300_000 }),
];
const restartFailed = (events, restartFailure, extra = {}, at = kT0 + 340_000) =>
  settleChannelCreateSuccess(run(events), { ok: true, gatewayRestartFailed: true, restartFailure, ...extra }, at);

describe("frontend/channel create progress model", () => {
  it("starts on the first row before any server event arrives", () => {
    const view = buildChannelCreateView(createChannelCreateOperation({ provider: "whatsapp", startedAt: kT0 }), kT0 + 500);
    expect(states(view)).toEqual(["active", "pending", "pending", "pending", "pending"]);
    expect(view.rows.map((entry) => entry.title)).toEqual([
      "Save channel settings",
      "Add WhatsApp to OpenClaw",
      "Stop gateway",
      "Start gateway",
      "Verify gateway is ready",
    ]);
    expect(view.statusLine).toBe("Step 1 of 5");
    expect(view.title).toBe("Adding WhatsApp channel");
    expect(row(view, "save").detail).toBe("Saving your channel settings and enabling the plugin.");
  });

  it("names the plugin download while OpenClaw adds the channel, timed on the server's clock", () => {
    const view = buildChannelCreateView(run(kThroughInstall), kT0 + 21_100);
    expect(states(view)).toEqual(["done", "active", "pending", "pending", "pending"]);
    expect(row(view, "save").elapsedMs).toBe(1000);
    expect(row(view, "register").elapsedMs).toBe(20_000);
    expect(row(view, "register").detail).toContain("downloads the WhatsApp plugin");
    expect(view.totalElapsedMs).toBe(21_100);
    expect(view.overdueNote).toBeNull();
  });

  it("says how long OpenClaw gets once the add is overdue", () => {
    const view = buildChannelCreateView(run(kThroughInstall), kT0 + 80_000);
    expect(view.overdueNote).toBe(
      "OpenClaw gets up to 2 min for this step. If it runs out, AlphaClaw tries to restore your previous settings and tells you why.",
    );
  });

  it("keeps the window open while a failed add could still be undone, then lets it be hidden", () => {
    expect(canHideChannelCreate(null)).toBe(false);
    expect(canHideChannelCreate(run([]))).toBe(false);
    expect(canHideChannelCreate(run(kThroughInstall))).toBe(false);
    expect(buildChannelCreateView(run(kThroughInstall), kT0 + 5000).canHide).toBe(false);
    // Binding is the last step that can be refused and undone.
    expect(canHideChannelCreate(run([...kThroughInstall, phase("binding", kT0 + 25_200)]))).toBe(false);

    expect(canHideChannelCreate(run(kThroughStop))).toBe(true);
    expect(buildChannelCreateView(run(kThroughStop), kT0 + 30_000).canHide).toBe(true);
    // A finished add, however it ended, can always be closed.
    expect(
      canHideChannelCreate(settleChannelCreateFailure(run(kThroughInstall), new Error("refused"), kT0 + 9000)),
    ).toBe(true);
  });

  it("moves to the stop row on the restart and reports the installed plugin", () => {
    const view = buildChannelCreateView(run(kThroughStop), kT0 + 30_500);
    expect(states(view)).toEqual(["done", "done", "active", "pending", "pending"]);
    expect(row(view, "register").detail).toBe("WhatsApp plugin installed.");
    expect(row(view, "register").elapsedMs).toBe(24_200);
    expect(row(view, "stop").detail).toBe("Asking OpenClaw to finish its current work (up to 3 min).");
    expect(row(view, "stop").elapsedMs).toBe(5200);
    expect(view.statusLine).toBe("Step 3 of 5");
    expect(view.activeTitle).toBe("Stop gateway");
  });

  it("explains a long drain in the stop row itself and never calls it overdue", () => {
    const view = buildChannelCreateView(run(kThroughStop), kT0 + 25_300 + 100_000);
    expect(row(view, "stop").detail).toBe(
      "OpenClaw is still finishing work in progress. AlphaClaw waits up to 3 min, then stops it.",
    );
    expect(view.overdueNote).toBeNull();
  });

  it("says when the gateway closed its port but did not exit and AlphaClaw stops it", () => {
    const operation = run([
      ...kThroughStop,
      step("stopping", "running", kT0 + 37_500, { detail: { phase: "terminating", reason: "closed_not_exited" } }),
    ]);
    const view = buildChannelCreateView(operation, kT0 + 38_000);
    expect(row(view, "stop").detail).toBe(
      "The gateway stopped accepting connections but has not exited. AlphaClaw is stopping it now.",
    );
    const overdue = buildChannelCreateView(operation, kT0 + 25_300 + 61_000);
    expect(overdue.overdueNote).toBe("AlphaClaw forces the stop if OpenClaw does not exit.");
  });

  it("gives start and readiness their own rows and the health check's budget", () => {
    const view = buildChannelCreateView(run(kThroughReady), kT0 + 40_000);
    expect(states(view)).toEqual(["done", "done", "done", "done", "active"]);
    expect(row(view, "stop").elapsedMs).toBe(6300);
    expect(row(view, "start").elapsedMs).toBe(2100);
    expect(row(view, "ready").detail).toBe("OpenClaw is loading plugins and connecting channels.");
    const overdue = buildChannelCreateView(run(kThroughReady), kT0 + 33_700 + 121_000);
    expect(overdue.overdueNote).toBe(
      "AlphaClaw waits up to 5 min for the health check, then reports what went wrong.",
    );
  });

  it("marks a wait behind another gateway operation on the stop row without a force-stop warning", () => {
    const operation = run([
      ...kThroughInstall,
      phase("restarting", kT0 + 25_300),
      step("waiting_for_lock", "running", kT0 + 25_400),
    ]);
    const view = buildChannelCreateView(operation, kT0 + 26_000);
    expect(row(view, "stop").state).toBe("active");
    expect(row(view, "stop").detail).toBe("Another gateway operation is running. This restart starts when it finishes.");
    const overdue = buildChannelCreateView(operation, kT0 + 25_300 + 61_000);
    expect(overdue.overdueNote).toBe("Another gateway operation is still running. This restart starts when it finishes.");
  });

  it("finishes every row and points WhatsApp at linking the phone", () => {
    const operation = settleChannelCreateSuccess(
      run(kThroughReady),
      { ok: true, channel: "whatsapp", restart: { durationMs: 12_000, downtimeMs: 9000 } },
      kT0 + 45_000,
    );
    const view = buildChannelCreateView(operation, kT0 + 999_000);
    expect(view.status).toBe(kChannelCreateStatus.SUCCEEDED);
    expect(states(view)).toEqual(["done", "done", "done", "done", "done"]);
    expect(row(view, "ready").elapsedMs).toBe(11_300);
    expect(view.totalElapsedMs).toBe(45_000);
    expect(view.title).toBe("WhatsApp channel added");
    expect(view.statusLine).toBe("Gateway ready.");
    expect(view.nextStep).toMatchObject({
      kind: "link",
      actionLabel: "Link WhatsApp",
      elsewhereActionLabel: "Open Channels",
    });
    expect(view.nextStep.text).toContain("Select Link WhatsApp to show a QR code");
    expect(view.nextStep.elsewhereText).toContain("Link WhatsApp (QR)");
  });

  it("points a bot channel at pairing, and says nothing it cannot know for other channels", () => {
    const telegram = buildChannelCreateView(
      settleChannelCreateSuccess(run(kThroughReady, "telegram"), { ok: true }, kT0 + 45_000),
      kT0 + 45_000,
    );
    expect(telegram.title).toBe("Telegram channel added");
    expect(telegram.nextStep).toEqual({
      kind: "pair",
      text: "Next, send your Telegram bot a direct message, then approve the pairing request on the Channels page.",
      actionLabel: null,
    });
    const clickclack = buildChannelCreateView(
      settleChannelCreateSuccess(run(kThroughReady, "clickclack"), { ok: true }, kT0 + 45_000),
      kT0 + 45_000,
    );
    expect(clickclack.nextStep).toBeNull();
  });

  it("keeps the channel and tells the operator to watch a gateway that is still starting", () => {
    const operation = restartFailed(kThroughReady, {
      code: "ready_timeout",
      error: "OpenClaw started but wasn't ready in time.",
      hint: "AlphaClaw keeps watching it.",
    });
    const view = buildChannelCreateView(operation, kT0 + 340_000);
    expect(view.status).toBe(kChannelCreateStatus.RESTART_FAILED);
    expect(states(view)).toEqual(["done", "done", "done", "done", "failed"]);
    expect(row(view, "ready").elapsedMs).toBe(306_300);
    expect(view.title).toBe("WhatsApp channel saved, gateway not ready yet");
    expect(view.statusLine).toBe("Restart stopped at step 5 of 5.");
    expect(view.failure).toEqual({
      headline: "The channel is saved, so you don't need to add it again. The gateway restart did not finish.",
      message: "OpenClaw started but wasn't ready in time.",
      hint: "AlphaClaw keeps watching it.",
      action: "status",
    });
  });

  it("leaves a gateway that automatic recovery owns to the status page", () => {
    const operation = restartFailed(kThroughStop, { code: "stop_failed", error: "Couldn't confirm the old gateway stopped." });
    const view = buildChannelCreateView(operation, kT0 + 340_000);
    expect(view.title).toBe("WhatsApp channel saved, gateway not running yet");
    expect(view.failure.action).toBe("status");
    expect(states(view)).toEqual(["done", "done", "failed", "pending", "pending"]);
  });

  it("offers a restart only when trying again is the remedy", () => {
    const refused = restartFailed(kThroughStop, { code: "stop_refused", error: "Nothing was stopped." });
    expect(buildChannelCreateView(refused, kT0).failure.action).toBe("restart");
    expect(describeChannelCreateTitle(refused)).toBe("WhatsApp channel saved, restart needed");
    const cancelled = restartFailed(kThroughStop, { code: "aborted", error: "The restart was cancelled." });
    expect(buildChannelCreateView(cancelled, kT0).failure.action).toBe("restart");
  });

  it("calls a restart that needs something fixed first blocked, not retryable", () => {
    for (const code of ["openclaw_package_refused", "required_plugins_refused"]) {
      const blocked = restartFailed(kThroughStop, { code, error: "Nothing was stopped.", hint: "Fix it, then try again." });
      expect(describeChannelCreateTitle(blocked)).toBe("WhatsApp channel saved, restart blocked");
      const blockedView = buildChannelCreateView(blocked, kT0);
      expect(blockedView.failure.action).toBe("status");
      expect(blockedView.failure.headline).toBe("The channel is saved, but the gateway restart could not start.");
    }
    const deferred = restartFailed(
      [...kThroughInstall, phase("restarting", kT0 + 25_300)],
      { code: "blocked", error: "An upgrade is running." },
      { restartDeferred: true },
      kT0 + 26_000,
    );
    const view = buildChannelCreateView(deferred, kT0 + 26_000);
    expect(states(view)).toEqual(["done", "done", "failed", "pending", "pending"]);
    expect(view.title).toBe("WhatsApp channel saved, restart blocked");
    expect(view.failure.headline).toBe("The channel is saved, but the gateway restart could not start.");
    expect(view.failure.action).toBe("status");
  });

  it("fails the row OpenClaw refused and says the settings were restored only when they were", () => {
    const refusal = Object.assign(new Error('Could not install the plugin for channel "whatsapp"'), { rollback: "restored" });
    const operation = settleChannelCreateFailure(run(kThroughInstall), refusal, kT0 + 30_000);
    const view = buildChannelCreateView(operation, kT0 + 30_000);
    expect(view.status).toBe(kChannelCreateStatus.FAILED);
    expect(states(view)).toEqual(["done", "failed", "pending", "pending", "pending"]);
    expect(row(view, "register").elapsedMs).toBe(28_900);
    expect(describeChannelCreateTitle(operation)).toBe("Couldn't add WhatsApp channel");
    expect(view.statusLine).toBe("Failed at step 2 of 5.");
    expect(view.failure).toEqual({
      headline: "Couldn't add WhatsApp to OpenClaw.",
      message: 'Could not install the plugin for channel "whatsapp"',
      hint: "Your previous settings were restored, so you can try again.",
      action: "form",
    });
    const incomplete = settleChannelCreateFailure(
      run(kThroughInstall),
      Object.assign(new Error("refused"), { rollback: "incomplete" }),
      kT0 + 30_000,
    );
    const incompleteView = buildChannelCreateView(incomplete, kT0 + 30_000);
    expect(incompleteView.failure.hint).toBe(
      "AlphaClaw could not undo every part of this change. Check the Channels list before you try again.",
    );
    expect(incompleteView.failure.action).toBe("channels");
    const unknown = settleChannelCreateFailure(run([]), new Error("Owner number is required"), kT0 + 200);
    const unknownView = buildChannelCreateView(unknown, kT0 + 200);
    expect(unknownView.failure.headline).toBe("Couldn't save the channel settings.");
    expect(unknownView.failure.hint).toBe("");
  });

  it("reports a lost stream as unknown, never as a failed add", () => {
    const lost = Object.assign(new Error("Channel operation stream disconnected"), { code: "stream_lost" });
    const operation = settleChannelCreateFailure(run(kThroughStop), lost, kT0 + 90_000);
    const view = buildChannelCreateView(operation, kT0 + 90_000);
    expect(view.status).toBe(kChannelCreateStatus.DISCONNECTED);
    expect(states(view)).toEqual(["done", "done", "unknown", "pending", "pending"]);
    expect(row(view, "stop").elapsedMs).toBeNull();
    expect(view.title).toBe("Lost the live connection");
    expect(view.statusLine).toBe("Connection lost at step 3 of 5.");
    expect(view.failure.message).toContain("may still be running");
    expect(view.failure.action).toBe("refresh");
  });

  it("tracks a reconnecting stream and ignores unknown or late events", () => {
    let operation = run(kThroughInstall);
    operation = applyChannelCreateEvent(operation, { event: "connection", data: { state: "reconnecting" } }, kT0 + 5000);
    expect(buildChannelCreateView(operation, kT0 + 5000).reconnecting).toBe(true);
    expect(applyChannelCreateEvent(operation, { event: "phase", data: { phase: "made_up" } }, kT0 + 5100)).toBe(operation);
    expect(applyChannelCreateEvent(operation, { event: "log", data: { text: "x" } }, kT0 + 5100)).toBe(operation);
    operation = applyChannelCreateEvent(operation, phase("configuring", kT0 + 6000).entry, kT0 + 6000);
    expect(buildChannelCreateView(operation, kT0 + 6000).reconnecting).toBe(false);
    const settled = settleChannelCreateSuccess(operation, { ok: true }, kT0 + 7000);
    expect(applyChannelCreateEvent(settled, phase("restarting", kT0 + 8000).entry, kT0 + 8000)).toBe(settled);
  });

  it("keeps a row's timer right when replayed events arrive late", () => {
    // The stream reconnects at +40s and replays the stop event stamped +25.5s.
    const operation = applyChannelCreateEvent(
      run(kThroughInstall),
      step("stopping", "running", kT0 + 25_500, { detail: { phase: "asking", graceSeconds: 180 } }).entry,
      kT0 + 40_000,
    );
    const view = buildChannelCreateView(operation, kT0 + 41_000);
    expect(row(view, "stop").elapsedMs).toBe(15_500);
  });

  it("sums the add up in one line for the page behind the window", () => {
    expect(describeChannelCreateSummary(null)).toBeNull();
    expect(describeChannelCreateSummary(run(kThroughStop))).toEqual({
      state: "active",
      title: "Adding WhatsApp channel",
      detail: "Step 3 of 5: stop gateway",
      actionLabel: "Show progress",
    });
    const failed = restartFailed(kThroughReady, { code: "ready_timeout", error: "Not ready." });
    expect(describeChannelCreateSummary(failed)).toEqual({
      state: "failed",
      title: "WhatsApp channel saved, gateway not ready yet",
      detail: "The channel is saved, so you don't need to add it again. The gateway restart did not finish.",
      actionLabel: "View details",
    });
    const lost = settleChannelCreateFailure(run(kThroughStop), Object.assign(new Error("x"), { code: "stream_lost" }), kT0);
    expect(describeChannelCreateSummary(lost).state).toBe("unknown");
  });

  it("renders nothing without an operation", () => {
    expect(buildChannelCreateView(null)).toBeNull();
  });
});
