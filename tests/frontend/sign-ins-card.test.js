import { beforeEach, describe, expect, it, vi } from "vitest";

let read;
vi.mock("preact/hooks", () => ({ useState: (value) => [value, () => {}] }));
vi.mock("../../lib/public/js/hooks/use-cached-fetch.js", () => ({ useCachedFetch: () => read }));

import { describeBrowser, SignInsCard } from "../../lib/public/js/components/sign-ins-card.js";

const textOf = (node) => {
  if (Array.isArray(node)) return node.map(textOf).join(" ");
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!node || typeof node !== "object") return "";
  if (typeof node.type === "function") return textOf(node.type(node.props));
  return `<${node.type}>${textOf(node.props?.children)}`;
};
const render = () => textOf(SignInsCard({})).replace(/\s+/g, " ");
const entry = (overrides = {}) => ({
  id: 1, firstAt: 1_800_000_000_000, lastAt: 1_800_000_000_000, attempts: 1, result: "signed_in",
  ip: "100.101.102.103", browser: "Mozilla/5.0 (Macintosh) Chrome/143.0 Safari/537.36", actor: "owner", ...overrides,
});

describe("frontend/sign-ins card", () => {
  beforeEach(() => {
    read = { data: null, error: null, refresh: async () => null };
  });

  it("names the browser and device", () => {
    expect(describeBrowser("Mozilla/5.0 (iPhone; CPU iPhone OS 26_0) Version/26.0 Mobile/15E148 Safari/604.1")).toBe("Safari on iPhone");
    expect(describeBrowser("Mozilla/5.0 (Macintosh) Chrome/143.0 Safari/537.36")).toBe("Chrome on Mac");
    expect(describeBrowser("Mozilla/5.0 (Windows NT 10.0) Chrome/143.0 Safari/537.36 Edg/143.0")).toBe("Edge on Windows");
    expect(describeBrowser("curl/8.9.1")).toBe("curl/8.9.1");
    expect(describeBrowser("")).toBe("Unknown browser");
  });

  it("shows time, address and browser of each sign-in, five at first", () => {
    read.data = { signIns: Array.from({ length: 7 }, (_, i) => entry({ id: i + 1, ip: `100.64.0.${i + 1}` })) };
    const markup = render();
    expect(markup.match(/<li/g)).toHaveLength(5);
    expect(markup).toContain("Chrome on Mac");
    expect(markup).toContain("100.64.0.5");
    expect(markup).toContain("Show all");
  });

  it("leaves room for real sign-ins when strangers fill the list", () => {
    read.data = {
      signIns: [
        ...Array.from({ length: 30 }, (_, i) => entry({ id: 100 + i, result: "blocked", ip: `203.0.113.${i}` })),
        entry({ id: 1, ip: "100.64.0.1" }),
      ],
    };
    const markup = render();
    expect(markup.match(/<li/g)).toHaveLength(3);
    expect(markup).toContain("100.64.0.1");
    expect(markup).toContain("Show all");
  });

  it("marks and counts what did not get in", () => {
    read.data = { signIns: [entry({ result: "blocked", attempts: 12, ip: "203.0.113.9" })] };
    expect(render()).toContain("Blocked, not on Tailscale ×12");
  });

  it("says so when the list can't be read, and shows members nothing", () => {
    read.error = Object.assign(new Error("boom"), { status: 500 });
    expect(render()).toContain("read the sign-ins.");
    read.error = Object.assign(new Error("Not allowed"), { status: 403 });
    expect(render()).toBe("");
  });
});
