import { beforeEach, describe, expect, it, vi } from "vitest";

// The page's own states come first on every render (the poll speed, the names
// lookup, the open dialog, the search text); only those are kept between
// renders, so a row that appears or disappears never shifts them.
const kPageStates = 4;
const hooks = { values: [], refs: [], index: 0, refIndex: 0, effects: [] };
vi.mock("preact/hooks", () => ({
  useState: (initial) => {
    const key = hooks.index++;
    const first = typeof initial === "function" ? initial() : initial;
    if (key >= kPageStates) return [first, () => {}];
    if (!(key in hooks.values)) hooks.values[key] = first;
    return [hooks.values[key], (next) => (hooks.values[key] = typeof next === "function" ? next(hooks.values[key]) : next)];
  },
  useRef: (value = null) => {
    const key = hooks.refIndex++;
    if (!(key in hooks.refs)) hooks.refs[key] = { current: value };
    return hooks.refs[key];
  },
  useMemo: (factory) => factory(),
  useCallback: (fn) => fn,
  useEffect: (effect) => hooks.effects.push(effect),
  useLayoutEffect: () => {},
}));

const kPoll = { data: null, refresh: vi.fn() };
vi.mock("../../lib/public/js/hooks/usePolling.js", () => ({
  usePolling: vi.fn(() => ({ data: kPoll.data, error: null, refresh: kPoll.refresh })),
}));
vi.mock("../../lib/public/js/lib/api.js", () => ({
  fetchTelegramGroups: vi.fn(),
  refreshTelegramGroupNames: vi.fn(async () => ({ ok: true, outcome: "ok", results: {}, remaining: 0 })),
  setTelegramGroupPolicy: vi.fn(),
  setTelegramBlockedSenders: vi.fn(),
}));
vi.mock("../../lib/public/js/components/toast.js", () => ({ showToast: vi.fn() }));
vi.mock("../../lib/public/js/lib/clipboard.js", () => ({ copyWithToast: vi.fn(async () => true), copyTextToClipboard: vi.fn(async () => true) }));

import { refreshTelegramGroupNames, setTelegramGroupPolicy } from "../../lib/public/js/lib/api.js";
import { copyWithToast } from "../../lib/public/js/lib/clipboard.js";
import { GroupsTab } from "../../lib/public/js/components/groups-tab/index.js";
import { GroupsRoute } from "../../lib/public/js/components/routes/groups-route.js";
import { useGroupsTab } from "../../lib/public/js/components/groups-tab/use-groups-tab.js";

// ALPH-GROUPS-288760 part 1a on the page: names from Telegram, the full ID on
// every row with a copy button, and one search field. Every id is made up.
const kForum = "-1009999000001";
const kSaved = "-1009999000002";
const kWaiting = "-1009999000003";
const kNameless = "-1009999000004";
const kData = {
  ok: true,
  configured: true,
  accountId: "default",
  owners: ["10001"],
  accountPolicy: "allowlist",
  visibleReplies: "automatic",
  blockedSenders: [],
  groupGuard: { enforced: true, reason: null },
  display: { status: "ok", accountId: "default", accounts: ["default"], multiAccount: false },
  groups: [
    { groupId: kForum, title: null, mode: "approved", trusted: [], topicOverrides: [], revision: "a", warnings: [], display: { status: "ok", title: "Synthetic Launch Forum", source: "telegram" } },
    { groupId: kSaved, title: "Saved Room", mode: "trusted", trusted: [], topicOverrides: [], revision: "b", warnings: [], display: { status: "not_in_chat", title: null } },
    { groupId: kWaiting, title: null, mode: "waiting", trusted: [], topicOverrides: [], revision: "c", display: { status: "ok", title: "Free Prize Admins", source: "telegram" } },
    { groupId: kNameless, title: null, mode: "blocked", trusted: [], topicOverrides: [], revision: "d", display: { status: "unchecked", title: null } },
  ],
};

const expandTree = (node) => {
  if (node == null || typeof node !== "object") return node;
  if (Array.isArray(node)) return node.map(expandTree);
  if (typeof node.type === "function") return expandTree(node.type(node.props || {}));
  const children = node.props?.children;
  if (children === undefined) return node;
  return { ...node, props: { ...node.props, children: expandTree(children) } };
};
const collectNodes = (node, out = []) => {
  if (node == null || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const child of node) collectNodes(child, out);
    return out;
  }
  out.push(node);
  collectNodes(node.props?.children, out);
  return out;
};
const collectText = (node) => {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(collectText).join("");
  return collectText(node.props?.children);
};
const hasClass = (node, name) => String(node.props?.class || "").split(/\s+/).includes(name);
const render = () => {
  hooks.index = 0;
  hooks.refIndex = 0;
  hooks.effects = [];
  return expandTree(GroupsTab({ accountId: "default" }));
};
const rowFor = (tree, groupId) => collectNodes(tree).filter((node) => hasClass(node, "groups-row")).find((row) => collectText(row).includes(groupId));
const searchInput = (tree) => collectNodes(tree).find((node) => node.type === "input" && node.props?.type === "search");
const liveStatus = (tree) => collectNodes(tree).find((node) => hasClass(node, "groups-search-status"));

describe("Groups page: names, IDs and search", () => {
  beforeEach(() => {
    hooks.values = [];
    hooks.refs = [];
    kPoll.data = structuredClone(kData);
    kPoll.refresh = vi.fn();
    vi.clearAllMocks();
  });

  it("shows the full ID with a copy button on every row, whatever the name", () => {
    const tree = render();
    for (const group of kData.groups) {
      const row = rowFor(tree, group.groupId);
      expect(row, group.groupId).toBeTruthy();
      const copy = collectNodes(row).find((node) => node.type === "button" && hasClass(node, "groups-copy-id"));
      expect(copy.props["aria-label"]).toBe("Copy group ID " + group.groupId);
      copy.props.onclick();
      expect(copyWithToast).toHaveBeenLastCalledWith(group.groupId, "the group ID");
    }
  });

  it("leads with Telegram's name on a ruled group and with the ID on a waiting or nameless one", () => {
    const tree = render();
    const title = (groupId) => collectText(collectNodes(rowFor(tree, groupId)).find((node) => hasClass(node, "groups-row-title")));
    expect(title(kForum)).toBe("Synthetic Launch Forum");
    expect(title(kSaved)).toBe("Saved Room");
    expect(title(kWaiting)).toBe(kWaiting);
    expect(title(kNameless)).toBe(kNameless);
    expect(collectText(rowFor(tree, kWaiting))).toContain("Name set in Telegram: Free Prize Admins");
    expect(collectText(rowFor(tree, kSaved))).toContain("Saved name, not confirmed by Telegram.");
    expect(collectText(rowFor(tree, kNameless))).toContain("Name not looked up yet.");
  });

  it("has one labelled search field with a live result count and a clear button", () => {
    let tree = render();
    const input = searchInput(tree);
    expect(input.props).toMatchObject({ placeholder: "Find a group by name or ID", "aria-label": "Find a group by name or ID", value: "" });
    expect(collectNodes(tree).filter((node) => node.type === "input" && node.props?.type === "search")).toHaveLength(1);
    expect(liveStatus(tree).props).toMatchObject({ role: "status", "aria-live": "polite" });
    expect(collectText(liveStatus(tree))).toBe("4 groups loaded");
    expect(collectNodes(tree).some((node) => hasClass(node, "groups-search-clear"))).toBe(false);

    input.props.oninput({ target: { value: "9999000001" } });
    tree = render();
    expect(collectText(liveStatus(tree))).toBe("1 of 4 groups");
    expect(collectNodes(tree).filter((node) => hasClass(node, "groups-row"))).toHaveLength(1);
    expect(rowFor(tree, kForum)).toBeTruthy();
    expect(searchInput(tree).props.value).toBe("9999000001");

    collectNodes(tree).find((node) => hasClass(node, "groups-search-clear")).props.onclick();
    tree = render();
    expect(collectNodes(tree).filter((node) => hasClass(node, "groups-row"))).toHaveLength(4);
  });

  it("says a pasted ID is not in the loaded list instead of showing the empty page", () => {
    searchInput(render()).props.oninput({ target: { value: "-1009999000099" } });
    const tree = render();
    const text = collectText(tree);
    expect(text).toContain("Not in the loaded list for this bot.");
    expect(text).not.toContain("No groups yet");
    expect(collectNodes(tree).filter((node) => hasClass(node, "groups-row"))).toHaveLength(0);
  });

  it("names the bot account beside every ID when the box runs several bots", () => {
    kPoll.data.display = { status: "ok", accountId: "default", accounts: ["default", "ops"], multiAccount: true };
    const tree = render();
    for (const group of kData.groups) expect(collectText(rowFor(tree, group.groupId))).toContain("bot account default");
    expect(collectText(liveStatus(tree))).toBe("4 groups loaded for bot account default");
  });

  it("looks names up once for groups with no answer yet, and again only when asked", async () => {
    const mount = () => {
      hooks.index = 0;
      hooks.refIndex = 0;
      hooks.effects = [];
      const result = useGroupsTab({ accountId: "default" });
      for (const effect of hooks.effects) effect();
      return result;
    };
    mount();
    await Promise.resolve();
    expect(refreshTelegramGroupNames).toHaveBeenCalledTimes(1);
    expect(refreshTelegramGroupNames).toHaveBeenLastCalledWith({ accountId: "default", groupIds: [kNameless], manual: false });
    const again = mount();
    mount();
    expect(refreshTelegramGroupNames).toHaveBeenCalledTimes(1);
    await again.refreshNames();
    expect(refreshTelegramGroupNames).toHaveBeenCalledTimes(2);
    expect(refreshTelegramGroupNames).toHaveBeenLastCalledWith({ accountId: "default", groupIds: null, manual: true });
    expect(setTelegramGroupPolicy).not.toHaveBeenCalled();
  });

  const mountHook = () => {
    hooks.index = 0;
    hooks.refIndex = 0;
    hooks.effects = [];
    const result = useGroupsTab({ accountId: "default" });
    for (const effect of hooks.effects) effect();
    return result;
  };
  const settle = async () => {
    for (let turn = 0; turn < 200; turn += 1) await Promise.resolve();
  };
  const kAsked = [{ groupId: kForum, status: "ok" }];
  const allNamed = () => {
    kPoll.data = structuredClone(kData);
    for (const group of kPoll.data.groups) if (group.display?.status === "unchecked") group.display = { status: "ok", title: "Synthetic room", source: "telegram" };
  };

  it("works through every batch after Refresh names, with only the first request marked as a person's", async () => {
    allNamed();
    const page = mountHook();
    expect(refreshTelegramGroupNames).not.toHaveBeenCalled();
    for (const remaining of [61, 31, 1, 0]) refreshTelegramGroupNames.mockResolvedValueOnce({ ok: true, outcome: "ok", results: kAsked, remaining });
    await page.refreshNames();
    expect(refreshTelegramGroupNames.mock.calls.map(([sent]) => sent)).toEqual([
      { accountId: "default", groupIds: null, manual: true },
      { accountId: "default", groupIds: null, manual: false },
      { accountId: "default", groupIds: null, manual: false },
      { accountId: "default", groupIds: null, manual: false },
    ]);
    expect(kPoll.refresh).toHaveBeenCalledTimes(4);
    expect(mountHook().names).toMatchObject({ busy: false, outcome: "ok", problem: null });
    expect(setTelegramGroupPolicy).not.toHaveBeenCalled();
  });

  it("stops asking as soon as Telegram asks for a wait, and after a fixed number of batches at most", async () => {
    allNamed();
    refreshTelegramGroupNames.mockResolvedValueOnce({ ok: true, outcome: "ok", results: kAsked, remaining: 400 });
    refreshTelegramGroupNames.mockResolvedValueOnce({ ok: true, outcome: "ok", results: [{ groupId: kForum, status: "rate_limited" }], remaining: 370, retryAfterSeconds: 30 });
    await mountHook().refreshNames();
    expect(refreshTelegramGroupNames).toHaveBeenCalledTimes(2);
    expect(mountHook().names).toMatchObject({ busy: false, outcome: "ok", retryAfterSeconds: 30 });

    refreshTelegramGroupNames.mockClear();
    refreshTelegramGroupNames.mockResolvedValue({ ok: true, outcome: "ok", results: kAsked, remaining: 5 });
    await mountHook().refreshNames();
    expect(refreshTelegramGroupNames).toHaveBeenCalledTimes(40);
    expect(mountHook().names).toMatchObject({ busy: false });
    refreshTelegramGroupNames.mockResolvedValue({ ok: true, outcome: "ok", results: {}, remaining: 0 });
  });

  it("starts no lookup of its own while one is running, however the list of unanswered groups changes", async () => {
    let release = null;
    refreshTelegramGroupNames.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)));
    mountHook();
    expect(refreshTelegramGroupNames).toHaveBeenCalledTimes(1);
    expect(mountHook().names.busy).toBe(true);
    for (const groupId of [kForum, kSaved, kWaiting]) {
      kPoll.data = structuredClone(kData);
      kPoll.data.groups.find((group) => group.groupId === groupId).display = { status: "unchecked", title: null };
      mountHook();
    }
    expect(refreshTelegramGroupNames).toHaveBeenCalledTimes(1);
    allNamed();
    release({ ok: true, outcome: "ok", results: kAsked, remaining: 0 });
    await settle();
    expect(mountHook().names.busy).toBe(false);
    mountHook();
    expect(refreshTelegramGroupNames).toHaveBeenCalledTimes(1);
  });

  it("with a group the server keeps no name for, asks nothing on its own on any later load", async () => {
    allNamed();
    kPoll.data.groups.find((group) => group.groupId === kNameless).display = { status: "over_limit", title: null };
    for (let load = 0; load < 5; load += 1) {
      mountHook();
      await settle();
    }
    expect(refreshTelegramGroupNames).not.toHaveBeenCalled();
    const tree = render();
    expect(collectText(rowFor(tree, kNameless))).toContain("This server already holds as many group names as it keeps for one bot account, so this name is not looked up.");
  });

  // More groups than the server looks up in one request (30).
  const kManyIds = Array.from({ length: 40 }, (unused, index) => "-10099990010" + String(index).padStart(2, "0"));
  const manyGroups = (statusOf) => {
    kPoll.data = structuredClone(kData);
    kPoll.data.groups = kManyIds.map((groupId, index) => {
      const status = statusOf(index);
      return { groupId, title: null, mode: "approved", trusted: [], topicOverrides: [], revision: "r" + index, warnings: [], display: { status, title: status === "ok" ? "Synthetic room" : null } };
    });
  };
  const firstBatch = (status) => kManyIds.slice(0, 30).map((groupId) => ({ groupId, status }));
  const laterLoads = async (count = 5) => {
    for (let load = 0; load < count; load += 1) {
      mountHook();
      await settle();
    }
  };

  it("stops on its own when Telegram cannot be reached, with groups still unanswered", async () => {
    manyGroups(() => "unchecked");
    refreshTelegramGroupNames.mockResolvedValueOnce({ ok: true, outcome: "unreachable", results: firstBatch("unreachable"), remaining: 10 });
    mountHook();
    await settle();
    expect(refreshTelegramGroupNames).toHaveBeenCalledTimes(1);
    manyGroups((index) => (index < 30 ? "unreachable" : "unchecked"));
    await laterLoads();
    expect(refreshTelegramGroupNames).toHaveBeenCalledTimes(1);
    expect(mountHook().names).toMatchObject({ busy: false, outcome: "unreachable", problem: null });
    expect(collectText(render())).toContain("Telegram could not be reached from this server.");
  });

  it("keeps a failed batch's problem on the page and asks nothing more on its own", async () => {
    manyGroups(() => "unchecked");
    refreshTelegramGroupNames.mockResolvedValueOnce({ ok: true, outcome: "ok", results: firstBatch("ok"), remaining: 10 });
    refreshTelegramGroupNames.mockRejectedValueOnce(Object.assign(new Error("lookup failed"), { problem: { title: "The name lookup failed unexpectedly." } }));
    mountHook();
    await settle();
    expect(refreshTelegramGroupNames).toHaveBeenCalledTimes(2);
    manyGroups((index) => (index < 30 ? "ok" : "unchecked"));
    await laterLoads();
    expect(refreshTelegramGroupNames).toHaveBeenCalledTimes(2);
    expect(mountHook().names).toMatchObject({ busy: false, problem: { title: "The name lookup failed unexpectedly." } });
    expect(collectText(render())).toContain("The name lookup failed unexpectedly.");
  });

  it("sends nothing more once a first load of more than thirty groups has been worked through", async () => {
    manyGroups(() => "unchecked");
    refreshTelegramGroupNames.mockResolvedValueOnce({ ok: true, outcome: "ok", results: firstBatch("ok"), remaining: 10 });
    refreshTelegramGroupNames.mockResolvedValueOnce({ ok: true, outcome: "ok", results: kManyIds.slice(30).map((groupId) => ({ groupId, status: "ok" })), remaining: 0 });
    mountHook();
    await settle();
    // The list read between the two batches is still on the page for a moment.
    manyGroups((index) => (index < 30 ? "ok" : "unchecked"));
    await laterLoads(2);
    manyGroups(() => "ok");
    await laterLoads(2);
    expect(refreshTelegramGroupNames.mock.calls.map(([sent]) => sent)).toEqual([
      { accountId: "default", groupIds: kManyIds, manual: false },
      { accountId: "default", groupIds: kManyIds, manual: false },
    ]);
  });

  it("asks once for a group that shows up later, and again for one whose answer the server no longer holds", async () => {
    allNamed();
    await laterLoads(2);
    expect(refreshTelegramGroupNames).not.toHaveBeenCalled();
    const added = "-1009999000777";
    kPoll.data.groups.push({ groupId: added, title: null, mode: "waiting", trusted: [], topicOverrides: [], revision: "n", display: { status: "unchecked", title: null } });
    await laterLoads(3);
    expect(refreshTelegramGroupNames).toHaveBeenCalledTimes(1);
    expect(refreshTelegramGroupNames).toHaveBeenLastCalledWith({ accountId: "default", groupIds: [added], manual: false });
    allNamed();
    await laterLoads(2);
    kPoll.data.groups[0].display = { status: "unchecked", title: null };
    await laterLoads(3);
    expect(refreshTelegramGroupNames).toHaveBeenCalledTimes(2);
    expect(refreshTelegramGroupNames).toHaveBeenLastCalledWith({ accountId: "default", groupIds: [kForum], manual: false });
  });

  // A spell in which the server holds no answer for a group the page already
  // asked about: Telegram asked the bot to wait, the names are not available,
  // the token is missing, or the server holds as many names as it keeps.
  it.each(["rate_limited", "unavailable", "no_token", "over_limit"])("asks nothing more on its own after a group it asked about reads %s for a while, however often that repeats", async (spell) => {
    const show = (status) => {
      kPoll.data = structuredClone(kData);
      kPoll.data.groups.find((group) => group.groupId === kNameless).display = { status, title: null };
    };
    refreshTelegramGroupNames.mockResolvedValueOnce({ ok: true, outcome: "ok", results: [{ groupId: kNameless, status: "rate_limited" }], remaining: 0, retryAfterSeconds: 5 });
    mountHook();
    await settle();
    expect(refreshTelegramGroupNames).toHaveBeenCalledTimes(1);
    for (let round = 0; round < 3; round += 1) {
      show(spell);
      await laterLoads(2);
      show("unchecked");
      await laterLoads(2);
    }
    expect(refreshTelegramGroupNames).toHaveBeenCalledTimes(1);

    const added = "-1009999000778";
    kPoll.data.groups.push({ groupId: added, title: null, mode: "waiting", trusted: [], topicOverrides: [], revision: "n", display: { status: "unchecked", title: null } });
    await laterLoads(2);
    expect(refreshTelegramGroupNames).toHaveBeenCalledTimes(2);
    expect(refreshTelegramGroupNames).toHaveBeenLastCalledWith({ accountId: "default", groupIds: [added], manual: false });

    await mountHook().refreshNames();
    expect(refreshTelegramGroupNames).toHaveBeenCalledTimes(3);
    expect(refreshTelegramGroupNames).toHaveBeenLastCalledWith({ accountId: "default", groupIds: null, manual: true });
  });

  it("drops a lookup that is still running when the page is left", async () => {
    allNamed();
    let release = null;
    refreshTelegramGroupNames.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)));
    hooks.index = 0;
    hooks.refIndex = 0;
    hooks.effects = [];
    const page = useGroupsTab({ accountId: "default" });
    const onLeave = hooks.effects.map((effect) => effect()).filter((cleanup) => typeof cleanup === "function");
    const lookup = page.refreshNames();
    expect(refreshTelegramGroupNames).toHaveBeenCalledTimes(1);
    for (const cleanup of onLeave) cleanup();
    release({ ok: true, outcome: "ok", results: kAsked, remaining: 400 });
    await lookup;
    expect(refreshTelegramGroupNames).toHaveBeenCalledTimes(1);
    expect(kPoll.refresh).not.toHaveBeenCalled();
  });

  it("starts the page afresh for each bot account, so one account's lookup never shows on another", () => {
    const pageFor = (accountId) => collectNodes(GroupsRoute({ accountId })).find((node) => node.type === GroupsTab);
    expect(pageFor("default").key).toBe("default");
    expect(pageFor("ops").key).toBe("ops");
    expect(pageFor("ops").props.accountId).toBe("ops");
  });
});
