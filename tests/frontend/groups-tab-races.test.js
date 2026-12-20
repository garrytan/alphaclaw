import { beforeEach, describe, expect, it, vi } from "vitest";

const hooks = { values: [], index: 0, effects: [] };
vi.mock("preact/hooks", () => ({
  useState: (initial) => {
    const key = hooks.index++;
    if (!(key in hooks.values)) hooks.values[key] = typeof initial === "function" ? initial() : initial;
    return [hooks.values[key], (next) => (hooks.values[key] = typeof next === "function" ? next(hooks.values[key]) : next)];
  },
  useRef: (value = null) => ({ current: value }),
  useMemo: (factory) => factory(),
  useCallback: (fn) => fn,
  useEffect: (effect) => hooks.effects.push(effect),
  useLayoutEffect: () => {},
}));

const kRefresh = vi.fn();
vi.mock("../../lib/public/js/hooks/usePolling.js", () => ({
  usePolling: vi.fn(() => ({ data: kData, error: null, refresh: kRefresh })),
}));
vi.mock("../../lib/public/js/lib/api.js", () => ({
  setTelegramGroupPolicy: vi.fn(async (_groupId, body) => (body.dryRun ? { revision: "rev-at-preview", preview: { before: null, after: null }, warnings: [] } : { changed: true })),
  setTelegramBlockedSenders: vi.fn(async () => ({ ok: true })),
  fetchTelegramGroups: vi.fn(),
}));
vi.mock("../../lib/public/js/components/toast.js", () => ({ showToast: vi.fn() }));

import { usePolling } from "../../lib/public/js/hooks/usePolling.js";
import { setTelegramBlockedSenders, setTelegramGroupPolicy } from "../../lib/public/js/lib/api.js";
import { showToast } from "../../lib/public/js/components/toast.js";
import { GroupsTab } from "../../lib/public/js/components/groups-tab/index.js";
import { BlockedPeople } from "../../lib/public/js/components/groups-tab/blocked-people.js";
import { GroupRow } from "../../lib/public/js/components/groups-tab/group-row.js";
import { ModeChangeDialog } from "../../lib/public/js/components/groups-tab/mode-change-dialog.js";

// GST-1975 PR 2b review notes: two races on the Groups page. Every id is fake.
const kData = {
  ok: true,
  configured: true,
  accountId: "default",
  owners: ["100000001"],
  accountPolicy: "allowlist",
  visibleReplies: "automatic",
  blockedSenders: [{ id: "100000007", label: "Spam bot" }],
  blockedSendersRevision: "rev-list",
  groupGuard: { enforced: true, reason: null },
  groups: [],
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

beforeEach(() => {
  hooks.values = [];
  hooks.effects = [];
  vi.clearAllMocks();
});

describe("groups page races", () => {
  it("reloads the block list past any poll already in flight after an unblock", async () => {
    hooks.index = 0;
    const blocked = collectNodes(GroupsTab({ accountId: "default" })).find((node) => node.type === BlockedPeople);
    await blocked.props.onChanged();
    expect(kRefresh).toHaveBeenCalledWith({ force: true });
  });

  it("saves the exact body the preview was checked with, under the preview's revision", async () => {
    const group = { groupId: "-1001111111111", title: "Placeholder group", mode: "approved", revision: "rev-old", trusted: [{ id: "300000001", scope: "conversation" }] };
    const render = (props) => {
      hooks.index = 0;
      return ModeChangeDialog({ mode: "approved", accountId: "default", onClose: () => {}, onSaved: () => {}, ...props });
    };
    render({ group });
    for (const effect of hooks.effects.splice(0)) effect();
    await vi.waitFor(() => expect(setTelegramGroupPolicy).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    const refreshed = { ...group, revision: "rev-new", trusted: [...group.trusted, { id: "300000002", scope: "actions" }] };
    const dialog = render({ group: refreshed });
    await dialog.props.onConfirm();
    const [, body, options] = setTelegramGroupPolicy.mock.calls[1];
    expect(body).toEqual({ mode: "approved", trusted: [{ id: "300000001", scope: "conversation" }], title: "Placeholder group" });
    expect(options).toEqual({ revision: "rev-at-preview", accountId: "default" });
  });

  it("saves the block list under the revision it was read at, and reloads it when another tab changed it", async () => {
    hooks.index = 0;
    expect(collectNodes(GroupsTab({ accountId: "default" })).find((node) => node.type === BlockedPeople).props.revision).toBe("rev-list");
    setTelegramBlockedSenders.mockRejectedValueOnce(Object.assign(new Error("changed"), { problem: { code: "revision_mismatch", revision: "rev-new" } }));
    const onChanged = vi.fn(async () => {});
    hooks.values = [];
    hooks.index = 0;
    const tree = BlockedPeople({ blockedSenders: kData.blockedSenders, revision: "rev-list", owners: kData.owners, onChanged });
    const unblock = collectNodes(tree).find((node) => typeof node.props?.onClick === "function");
    await unblock.props.onClick();
    expect(setTelegramBlockedSenders).toHaveBeenCalledWith([], { revision: "rev-list" });
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining("Someone changed the block list"), "error");
  });

  it("refreshes the page and closes the dialog when the group changed after the preview", async () => {
    const group = { groupId: "-1001111111111", title: "Placeholder group", mode: "silent", revision: "rev-old", trusted: [] };
    const onClose = vi.fn();
    const onSaved = vi.fn();
    const render = () => {
      hooks.index = 0;
      return ModeChangeDialog({ group, mode: "approved", accountId: "default", onClose, onSaved });
    };
    render();
    for (const effect of hooks.effects.splice(0)) effect();
    await vi.waitFor(() => expect(setTelegramGroupPolicy).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    setTelegramGroupPolicy.mockRejectedValueOnce(Object.assign(new Error("changed"), { problem: { code: "revision_mismatch", revision: "rev-new" } }));
    await render().props.onConfirm();
    expect(onSaved).toHaveBeenCalledWith(null);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining("Someone changed this group"), "error");
  });

  it("shows stale migrated ID cleanup in preview and emits truthful pending-activation toast instead of claiming active", async () => {
    const group = { groupId: "-1009999000001", title: "Synthetic Forum", mode: "waiting", revision: "rev-1", trusted: [] };
    setTelegramGroupPolicy
      .mockResolvedValueOnce({
        revision: "rev-1",
        preview: { before: null, after: { enabled: true }, cleanedMigratedIds: ["-4000000001"] },
        warnings: [],
      })
      .mockResolvedValueOnce({
        changed: true,
        mode: "approved",
        activation: {
          state: "pending_activation",
          summary: "waiting for OpenClaw reload",
          detail: "Saved to openclaw.json; waiting for OpenClaw runtime.",
        },
      });

    const onClose = vi.fn();
    const onSaved = vi.fn();
    const render = () => {
      hooks.index = 0;
      return ModeChangeDialog({ group, mode: "approved", accountId: "default", onClose, onSaved });
    };
    render();
    for (const effect of hooks.effects.splice(0)) effect();
    await vi.waitFor(() => expect(setTelegramGroupPolicy).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 0));

    const dialog = render();
    const dialogJson = JSON.stringify(dialog);
    expect(dialogJson).toContain("-4000000001");

    await dialog.props.onConfirm();
    expect(showToast).toHaveBeenCalledWith(
      expect.stringMatching(/pending OpenClaw activation/i),
      "warning",
    );
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("switches polling interval from 10s to 2.5s while any group is pending activation", () => {
    const prevGroups = kData.groups;
    kData.groups = [{ groupId: "-1009999000001", mode: "approved", activation: { state: "pending_activation" } }];
    try {
      hooks.index = 0;
      GroupsTab({ accountId: "default" });
      for (const effect of hooks.effects.splice(0)) effect();
      hooks.index = 0;
      GroupsTab({ accountId: "default" });
      expect(usePolling.mock.calls.at(-1)[1]).toBe(2500);
      expect(usePolling.mock.calls.at(-1)[2]).toEqual({ cacheKey: "/api/telegram/groups?accountId=default" });
    } finally {
      kData.groups = prevGroups;
    }
  });

  it("renders a Finish blocking retry button whenever pendingBlockAt is set, even when mode is already blocked and leaveError is null", async () => {
    const group = {
      groupId: "-1009999000001",
      title: "Synthetic Blocked Forum",
      mode: "blocked",
      revision: "rev-pending",
      pendingBlockAt: "2026-12-20T17:01:00.000Z",
      leaveError: null,
      trusted: [],
      warnings: [],
      topicOverrides: [],
    };
    const onChanged = vi.fn();
    hooks.index = 0;
    const tree = GroupRow({ group, owners: kData.owners, accountId: "default", onChangeMode: vi.fn(), onChanged });
    const nodes = collectNodes(tree);
    const finishBtn = nodes.find((node) => node.props?.idleLabel === "Finish blocking");
    expect(finishBtn).toBeDefined();
    await finishBtn.props.onClick();
    expect(setTelegramGroupPolicy).toHaveBeenCalledWith(
      "-1009999000001",
      { mode: "blocked", title: "Synthetic Blocked Forum" },
      { revision: "rev-pending", accountId: "default" },
    );
    expect(onChanged).toHaveBeenCalledTimes(1);
  });
});
