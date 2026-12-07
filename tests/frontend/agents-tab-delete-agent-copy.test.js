import { describe, expect, it } from "vitest";
import {
  resolveBlockedReason,
} from "../../lib/public/js/components/agents-tab/delete-agent-copy.js";

const preview = (overrides = {}) => ({
  agentId: "ops",
  state: "configured",
  refusal: null,
  gatewayServing: true,
  busy: false,
  counts: { bindings: 2, cronJobs: 1 },
  history: { hasDatabase: true, bytes: 200_000_000, approximate: false },
  workspace: { exists: true, bytes: 100_000_000, approximate: false, retainedBy: null },
  snapshot: { available: true, reason: null, fits: true, neededBytes: 1e9, availableBytes: 5e9 },
  ...overrides,
});

describe("Delete Agent dialog copy", () => {
  it("names why Delete is disabled, as visible text", () => {
    const ready = { loading: false, data: preview(), error: null };
    expect(resolveBlockedReason({ previewState: ready, snapshotOn: true })).toBeNull();
    expect(resolveBlockedReason({ previewState: { loading: true }, snapshotOn: true })).toBe("Checking the agent…");
    expect(resolveBlockedReason({ previewState: { loading: false, error: new Error("x") }, snapshotOn: true })).toMatch(/turn off the snapshot/);
    expect(resolveBlockedReason({ previewState: { loading: false, error: new Error("x") }, snapshotOn: false })).toBeNull();
    expect(resolveBlockedReason({ previewState: { ...ready, data: preview({ gatewayServing: false }) }, snapshotOn: false })).toBe("The gateway isn't running. Delete the agent once it's back.");
    expect(resolveBlockedReason({ previewState: { ...ready, data: preview({ refusal: "Default agent cannot be deleted" }) }, snapshotOn: false })).toBe("Default agent cannot be deleted");
    expect(resolveBlockedReason({ previewState: { ...ready, data: preview({ busy: true }) }, snapshotOn: false })).toMatch(/Another agent delete/);
    expect(resolveBlockedReason({ previewState: { ...ready, data: preview({ snapshot: { available: true, fits: false } }) }, snapshotOn: true })).toBe("Not enough disk for the snapshot.");
    expect(resolveBlockedReason({ previewState: { ...ready, data: preview({ snapshot: { available: false } }) }, snapshotOn: true })).toBe("Turn off the snapshot to delete this agent.");
  });

});
