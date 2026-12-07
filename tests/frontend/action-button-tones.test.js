import { describe, expect, it } from "vitest";
import {
  ActionButton,
  getActionButtonToneClass,
} from "../../lib/public/js/components/action-button.js";

const kRawPalette = /\b(?:bg|text|border)-(?:gray|green|yellow|red|blue|purple|cyan|indigo)-\d/;
const buttonClass = (props) => String(ActionButton({ idleLabel: "Go", ...props }).props.class);

describe("frontend/action button tones", () => {
  it("keeps subtle as an alias of neutral", () => {
    expect(buttonClass({ tone: "subtle" })).toBe(buttonClass({ tone: "neutral" }));
    expect(buttonClass({ tone: "subtle", disabled: true })).toBe(
      buttonClass({ tone: "neutral", disabled: true }),
    );
  });

  it("uses no raw palette classes for any tone", () => {
    for (const tone of ["primary", "secondary", "success", "danger", "ghost", "neutral", "subtle", "warning"]) {
      expect(buttonClass({ tone })).not.toMatch(kRawPalette);
    }
  });

  it("dims a plain-disabled neutral or warning button but not a loading one", () => {
    expect(getActionButtonToneClass("neutral", false)).toContain("opacity-50");
    expect(getActionButtonToneClass("warning", false)).toContain("cursor-not-allowed");
    expect(getActionButtonToneClass("neutral", false, true)).toBe("ac-btn-neutral");
    expect(getActionButtonToneClass("primary", false)).toBe("ac-btn-cyan");
  });

});
