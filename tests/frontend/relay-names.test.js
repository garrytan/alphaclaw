import { describe, expect, it } from "vitest";
import { buildRelayNames, kUnknownRelayNames } from "../../lib/public/js/components/relay-tab/names.js";
import { buildArchiveModel } from "../../lib/public/js/components/relay-tab/model.js";

describe("Relay page display names", () => {
  const names = buildRelayNames({
    names: { "capy-aaa": "Garden planner" },
    bindings: [{ agent: "capy-aaa", threadCode: "PLAN-7" }, { agent: "capy-bbb", threadCode: "SHED-12" }, { agent: "capy-ccc", threadCode: "jam_01ABC" }],
    boxAgent: "fern",
  });

  it("shows the name, else the thread code, else Unnamed, and leaves this box's agent alone", () => {
    expect(["capy-aaa", "CAPY-AAA", "capy-aaa#released-9", "capy-bbb", "capy-ccc", "fern"].map(names.titleOf)).toEqual([
      "Garden planner", "Garden planner", "Garden planner", "SHED-12", "Unnamed", null,
    ]);
    expect(names.textOf("capy-aaa")).toBe("Garden planner (@capy-aaa)");
    expect(names.textOf("fern")).toBe("@fern");
    expect(names.canName("fern")).toBe(false);
    expect(names.titleOf("constructor")).toBe("Unnamed");
  });

  it("shows only ids, and no way to name one, while the names are unknown", () => {
    expect(kUnknownRelayNames.titleOf("capy-aaa")).toBeNull();
    expect(kUnknownRelayNames.textOf("capy-aaa")).toBe("@capy-aaa");
    expect(kUnknownRelayNames.canName("capy-aaa")).toBe(false);
  });

  it("names the peer that is over its archive budget", () => {
    const archive = { enabled: true, phase: "ready", overBudget: [{ peer: "capy-aaa", code: "peer_budget_daily", conversations: 1 }] };
    expect(buildArchiveModel(archive, names.textOf).overBudget[0].text).toMatch(/^Garden planner \(@capy-aaa\) reached/);
  });
});
