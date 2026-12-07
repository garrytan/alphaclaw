import { describe, expect, it } from "vitest";
import {
  filterNavSectionsForRole,
  getSelectedNavId,
  kNavSections,
} from "../../lib/public/js/lib/app-navigation.js";

describe("app-navigation sections", () => {
  it("hides Dashboards from members", () => {
    const memberIds = filterNavSectionsForRole(kNavSections, "member").flatMap(
      (s) => s.items.map((i) => i.id),
    );
    expect(memberIds).not.toContain("dashboards");
  });

  it("selects the relay nav item for /relay locations", () => {
    expect(getSelectedNavId({ location: "/relay" })).toBe("relay");
    expect(getSelectedNavId({ location: "/relay?tab=log" })).toBe("relay");
  });

  it("selects the team nav item for /team locations", () => {
    expect(getSelectedNavId({ location: "/team" })).toBe("team");
    expect(getSelectedNavId({ location: "/team/anything" })).toBe("team");
  });
});

describe("claude-code launcher nav item", () => {
  it("is hidden from members (firing bills the owner's claude.ai account)", () => {
    const memberSections = filterNavSectionsForRole(kNavSections, "member");
    const memberIds = memberSections.flatMap((s) => s.items.map((i) => i.id));
    expect(memberIds).not.toContain("claude-code");
    const adminIds = filterNavSectionsForRole(kNavSections, "admin").flatMap(
      (s) => s.items.map((i) => i.id),
    );
    expect(adminIds).toContain("claude-code");
  });
});
