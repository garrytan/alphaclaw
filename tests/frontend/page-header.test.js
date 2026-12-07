import { describe, expect, it } from "vitest";
import { RoutePageHeader } from "../../lib/public/js/components/page-header.js";
import { kRoutes } from "../../lib/public/js/lib/routes.js";

const collectNodes = (node, out = []) => {
  if (node == null || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const child of node) collectNodes(child, out);
    return out;
  }
  out.push(node);
  if (node.props) collectNodes(node.props.children, out);
  return out;
};

const textOf = (node) =>
  collectNodes(node)
    .flatMap((vnode) => [vnode.props?.children].flat())
    .filter((child) => typeof child === "string")
    .join("");

describe("RoutePageHeader", () => {
  it("gives every route a title, and omits the purpose line where the route has none", () => {
    for (const route of kRoutes) {
      const nodes = collectNodes(RoutePageHeader({ routeId: route.id }));
      expect(textOf(nodes.find((vnode) => vnode.type === "h1")), route.id).toBe(route.title);
      expect(nodes.some((vnode) => vnode.type === "p"), route.id).toBe(Boolean(route.purpose));
    }
  });

  it("takes a title override (an agent's name) and puts actions on the right", () => {
    const action = { type: "button", props: { children: "Run" } };
    const nodes = collectNodes(RoutePageHeader({ routeId: "agents", title: "Scout", actions: action }));
    expect(textOf(nodes.find((vnode) => vnode.type === "h1"))).toBe("Scout");
    const actions = nodes.find((vnode) => vnode.props?.class === "ac-page-header-actions");
    expect(actions.props.children).toBe(action);
  });
});
