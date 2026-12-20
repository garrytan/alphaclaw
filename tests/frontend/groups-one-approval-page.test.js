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

const kPeopleState = { loading: false, error: null, people: null, retry: vi.fn() };
vi.mock("../../lib/public/js/components/groups-tab/use-group-people.js", () => ({
  useGroupPeople: vi.fn(() => kPeopleState),
}));
vi.mock("../../lib/public/js/lib/api.js", () => ({
  setTelegramGroupPolicy: vi.fn(),
  setTelegramBlockedSenders: vi.fn(async () => ({ ok: true })),
  testTelegramGroup: vi.fn(),
  fetchTelegramGroups: vi.fn(),
}));
vi.mock("../../lib/public/js/components/toast.js", () => ({ showToast: vi.fn() }));

import { setTelegramGroupPolicy } from "../../lib/public/js/lib/api.js";
import { useGroupPeople } from "../../lib/public/js/components/groups-tab/use-group-people.js";
import { DownstreamNote } from "../../lib/public/js/components/groups-tab/downstream-note.js";
import { GroupRow } from "../../lib/public/js/components/groups-tab/group-row.js";
import { ModeChangeDialog } from "../../lib/public/js/components/groups-tab/mode-change-dialog.js";
import { PeoplePicker } from "../../lib/public/js/components/groups-tab/people-picker.js";
import { ProblemCard } from "../../lib/public/js/components/groups-tab/parts.js";

// TG-28393 v3 on the Groups page: a fresh forum group, two people picked by
// name, one approval, and the row says what the host was told. Every id and
// name is fake.
const kOwner = "10001";
const kFreshForum = "-1009999000001";
const kGroup = { groupId: kFreshForum, title: "Synthetic Launch Forum", mode: "waiting", revision: "rev-waiting", trusted: [] };
const kOffered = [
  { id: kOwner, name: "Olive Owner", verified: true, role: "creator", isOwner: true },
  { id: "20001", name: "Avery Example", verified: true, role: "administrator", isOwner: false },
  { id: "30002", name: "Blake Example", verified: true, role: "member", isOwner: false },
];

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
const squash = (text) => text.replace(/\s+/g, " ").trim();
const renderFresh = (vnodeFactory) => {
  hooks.values = [];
  hooks.index = 0;
  hooks.effects = [];
  return expandTree(vnodeFactory());
};
const flush = async () => {
  for (let turn = 0; turn < 5; turn += 1) await Promise.resolve();
};

beforeEach(() => {
  hooks.values = [];
  hooks.index = 0;
  hooks.effects = [];
  Object.assign(kPeopleState, { loading: false, error: null, people: null });
  vi.mocked(setTelegramGroupPolicy).mockReset();
  vi.mocked(useGroupPeople).mockClear();
});

describe("PeoplePicker", () => {
  const picker = (props = {}) => renderFresh(() => PeoplePicker({ group: kGroup, owners: [kOwner], accountId: "default", picked: [], onChange: () => {}, ...props }));
  const checkboxes = (tree) => collectNodes(tree).filter((node) => node.type === "input" && node.props?.type === "checkbox");

  it("asks for this group's people", () => {
    picker();
    expect(useGroupPeople).toHaveBeenCalledWith({ groupId: kFreshForum, accountId: "default" });
  });

  it("offers people by name with their full Telegram user id and a tick, never the owner", () => {
    kPeopleState.people = kOffered;
    const tree = picker();
    expect(checkboxes(tree).map((node) => node.props["aria-label"])).toEqual(["Trust Avery Example (20001)", "Trust Blake Example (30002)"]);
    const text = squash(collectText(tree));
    expect(text).toContain("Avery Example");
    expect(text).toContain("20001");
    expect(text).toContain("30002");
    expect(text).not.toContain("Olive Owner");
    expect(text).not.toContain(kOwner);
  });

  it("ticks a person for conversation and keeps the Actions / Conversation choice for a ticked person", () => {
    kPeopleState.people = kOffered;
    const onChange = vi.fn();
    const tree = picker({ onChange });
    checkboxes(tree)[0].props.onchange();
    expect(onChange).toHaveBeenCalledWith([{ id: "20001", scope: "conversation", label: "Avery Example" }]);

    const picked = [{ id: "20001", scope: "conversation", label: "Avery Example" }];
    const ticked = picker({ picked, onChange });
    expect(checkboxes(ticked).map((node) => node.props.checked)).toEqual([true, false]);
    const labels = squash(collectText(ticked));
    expect(labels).toContain("Conversation");
    expect(labels).toContain("Actions");
    expect(labels).toContain("1 person ticked.");
  });

  it("shows loading, then says plainly when nobody is offered and keeps the manual entry", () => {
    kPeopleState.loading = true;
    expect(squash(collectText(picker()))).toContain("Loading the people in this group…");
    Object.assign(kPeopleState, { loading: false, people: [kOffered[0]] });
    const tree = picker();
    expect(squash(collectText(tree))).toContain("Telegram offered nobody to pick for this group. Add someone by their Telegram user id below.");
    expect(checkboxes(tree)).toHaveLength(0);
    expect(collectNodes(tree).some((node) => node.props?.placeholder === "Telegram user id")).toBe(true);
  });

  it("shows a failed request as an error with the manual entry still usable, never as an empty list", () => {
    Object.assign(kPeopleState, { error: new Error("Telegram did not answer the people request"), people: null });
    const onChange = vi.fn();
    const tree = picker({ onChange });
    const text = squash(collectText(tree));
    expect(text).toContain("Could not load the people in this group.");
    expect(text).toContain("Telegram did not answer the people request");
    expect(text).not.toContain("offered nobody");
    const idInput = collectNodes(tree).find((node) => node.props?.placeholder === "Telegram user id");
    expect(idInput.props.disabled).toBe(false);
  });

  it("adds a typed Telegram user id to the ticked people and refuses an owner id", () => {
    kPeopleState.people = [];
    const onChange = vi.fn();
    hooks.values = [];
    const render = () => {
      hooks.index = 0;
      return expandTree(PeoplePicker({ group: kGroup, owners: [kOwner], picked: [], onChange }));
    };
    const find = (tree, placeholder) => collectNodes(tree).find((node) => node.props?.placeholder === placeholder);
    const add = (tree) => collectNodes(tree).find((node) => node.type === "button" && squash(collectText(node)) === "Add to the list");
    find(render(), "Telegram user id").props.oninput({ target: { value: kOwner } });
    add(render()).props.onclick?.({ preventDefault: () => {} });
    expect(squash(collectText(render()))).toContain("That is an owner.");
    expect(onChange).not.toHaveBeenCalled();
    find(render(), "Telegram user id").props.oninput({ target: { value: "50005" } });
    find(render(), "Name (optional)").props.oninput({ target: { value: "Devon Example" } });
    add(render()).props.onclick?.({ preventDefault: () => {} });
    expect(onChange).toHaveBeenCalledWith([{ id: "50005", scope: "conversation", label: "Devon Example" }]);
  });
});

describe("ModeChangeDialog with picked people", () => {
  const pickerOf = (tree) => collectNodes([tree, tree.props?.details]).find((node) => node.type === PeoplePicker);

  it("sends two ticked people and the group in one preview, one confirm and one save", async () => {
    vi.mocked(setTelegramGroupPolicy).mockImplementation(async (_groupId, body) =>
      body.dryRun
        ? { revision: "rev-at-preview", preview: { before: null, after: null }, warnings: [] }
        : { changed: true, downstream: { state: "granted", authorized: true, scope: "chat-only", people: ["20001", "30002"] } },
    );
    const onSaved = vi.fn();
    const onClose = vi.fn();
    const render = () => {
      hooks.index = 0;
      return ModeChangeDialog({ group: kGroup, mode: "trusted", accountId: "default", owners: [kOwner], onClose, onSaved });
    };
    const settle = async () => {
      for (const effect of hooks.effects.splice(0)) effect();
      await flush();
    };

    let tree = render();
    await settle();
    expect(pickerOf(tree).props).toMatchObject({ group: kGroup, owners: [kOwner], accountId: "default", picked: [] });
    pickerOf(tree).props.onChange([
      { id: "30002", scope: "conversation", label: "Blake Example" },
      { id: "20001", scope: "conversation", label: "Avery Example" },
    ]);
    tree = render();
    await settle();
    const expected = [
      { id: "20001", scope: "conversation", label: "Avery Example" },
      { id: "30002", scope: "conversation", label: "Blake Example" },
    ];
    const lastDryRun = vi.mocked(setTelegramGroupPolicy).mock.calls.filter((call) => call[1].dryRun).at(-1);
    expect(lastDryRun[0]).toBe(kFreshForum);
    expect(lastDryRun[1]).toMatchObject({ mode: "trusted", dryRun: true, trusted: expected });

    tree = render();
    const confirm = collectNodes(tree).find((node) => typeof node.props?.onConfirm === "function");
    expect(confirm.props.confirmLabel).toBe("Save trusted people");
    await confirm.props.onConfirm();
    const saves = vi.mocked(setTelegramGroupPolicy).mock.calls.filter((call) => !call[1].dryRun);
    expect(saves).toHaveLength(1);
    expect(saves[0][1]).toEqual({ mode: "trusted", title: "Synthetic Launch Forum", trusted: expected });
    expect(saves[0][2]).toEqual({ revision: "rev-at-preview", accountId: "default" });
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("offers no picker for a mode that names nobody", () => {
    vi.mocked(setTelegramGroupPolicy).mockResolvedValue({ revision: "rev-at-preview", preview: { before: null, after: null }, warnings: [] });
    hooks.index = 0;
    const tree = ModeChangeDialog({ group: kGroup, mode: "silent", accountId: "default", onClose: () => {}, onSaved: () => {} });
    expect(pickerOf(tree)).toBe(undefined);
  });
});

describe("the row says what the host was told", () => {
  const kTrusted = [
    { id: "20001", scope: "conversation", label: "Avery Example" },
    { id: "30002", scope: "conversation", label: "Blake Example" },
  ];
  const rowText = (group) => squash(collectText(renderFresh(() => GroupRow({ group, owners: [kOwner], accountId: "default", onChangeMode: () => {}, onChanged: () => {} }))));

  it("shows one plain granted line with both people and their full ids", () => {
    const group = { ...kGroup, mode: "trusted", trusted: kTrusted, downstream: { state: "granted", authorized: true, scope: "chat-only", people: ["20001", "30002"] } };
    const note = squash(collectText(renderFresh(() => DownstreamNote({ group }))));
    expect(note).toBe("The host was told. The rule allows these people to be heard here for chat only: Avery Example 20001, Blake Example 30002.");
    expect(rowText(group)).toContain(note);
  });

  it("shows not_connected as a labelled warning with the human step in full, and never says the people are heard", () => {
    const humanStep = "No host consent hook is connected; approve this group in your host's access policy before these people can talk to the bot.";
    const group = { ...kGroup, mode: "trusted", trusted: kTrusted, downstream: { state: "not_connected", authorized: false, humanStep } };
    const tree = renderFresh(() => DownstreamNote({ group }));
    const note = squash(collectText(tree));
    expect(note).toBe("Host not told: do the step below" + humanStep);
    expect(collectNodes(tree).some((node) => node.props?.title === humanStep)).toBe(false);
    const row = rowText(group);
    expect(row).toContain(humanStep);
    expect(row).not.toMatch(/heard here/);
    expect(row).not.toContain("The host was told");
  });

  it("shows nothing downstream for a row an older server sends without it", () => {
    expect(renderFresh(() => DownstreamNote({ group: { ...kGroup, mode: "trusted", trusted: kTrusted } }))).toBe(null);
    expect(rowText({ ...kGroup, mode: "trusted", trusted: kTrusted })).toContain("Only you and these people are heard here.");
  });

  it("lets a group that is trusted already pick more people by name through the same preview and confirm", () => {
    const onChangeMode = vi.fn();
    const group = { ...kGroup, mode: "trusted", trusted: kTrusted };
    const tree = renderFresh(() => GroupRow({ group, owners: [kOwner], accountId: "default", onChangeMode, onChanged: () => {} }));
    const button = collectNodes(tree).find((node) => node.type === "button" && squash(collectText(node)) === "Pick people by name");
    button.props.onclick?.({ preventDefault: () => {} });
    expect(onChangeMode).toHaveBeenCalledWith(group, "trusted");
    const waiting = renderFresh(() => GroupRow({ group: kGroup, owners: [kOwner], accountId: "default", onChangeMode, onChanged: () => {} }));
    expect(squash(collectText(waiting))).not.toContain("Pick people by name");
  });

  it("shows a 502 host_consent_failed problem body and that nothing was changed", () => {
    const problem = {
      status: 502,
      code: "host_consent_failed",
      title: "The host access policy refused or could not record this group consent",
      fix: "Nothing was saved. Check the host consent hook (ALPHACLAW_TELEGRAM_HOST_CONSENT_HOOK) and try again.",
      retry: "after the host hook is healthy",
      sideEffects: "none",
    };
    const text = squash(collectText(renderFresh(() => ProblemCard({ problem, action: "trusted" }))));
    expect(text).toContain("The host access policy refused or could not record this group consent");
    expect(text).toContain("Nothing was changed.");
    expect(text).toContain("host_consent_failed");
  });
});
