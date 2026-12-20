import { beforeEach, describe, expect, it, vi } from "vitest";

const hooks = { values: [], index: 0, effects: [], ran: new Set() };
vi.mock("preact/hooks", () => {
  const slot = (initial) => {
    const key = hooks.index++;
    if (!(key in hooks.values)) hooks.values[key] = typeof initial === "function" ? initial() : initial;
    return key;
  };
  return {
    useState: (initial) => {
      const key = slot(initial);
      return [hooks.values[key], (next) => (hooks.values[key] = typeof next === "function" ? next(hooks.values[key]) : next)];
    },
    useRef: (value = null) => hooks.values[slot(() => ({ current: value }))],
    useCallback: (fn) => fn,
    useEffect: (effect) => {
      const key = hooks.index++;
      if (!hooks.ran.has(key) && !hooks.effects.some(([queued]) => queued === key)) hooks.effects.push([key, effect]);
    },
  };
});
vi.mock("../../lib/public/js/lib/api/telegram-discovery-import.js", () => ({
  fetchTelegramDiscoveryImport: vi.fn(),
  importTelegramDiscoverySnapshot: vi.fn(),
  clearTelegramDiscoveryImport: vi.fn(),
}));

import {
  clearTelegramDiscoveryImport,
  fetchTelegramDiscoveryImport,
  importTelegramDiscoverySnapshot,
} from "../../lib/public/js/lib/api/telegram-discovery-import.js";
import { useDiscoveryImport } from "../../lib/public/js/components/groups-tab/use-discovery-import.js";

const kForum = "-1009900001001";
const kGrant = "grnt_synthetic_v1_001";
const kEmpty = { ok: true, displayOnly: true, liveBotCheckPerformed: false, grants: [], items: [], pagination: { page: 1, pageSize: 5, total: 0, totalPages: 0, hasMore: false, nextPage: null }, filters: { q: "" } };
const listOf = (ids, extra = {}) => ({
  ...kEmpty,
  grants: [{ grantId: kGrant, complete: true }],
  items: ids.map((chatId) => ({ chatId, grantId: kGrant })),
  pagination: { page: 1, pageSize: 5, total: ids.length, totalPages: 1, hasMore: false, nextPage: null },
  ...extra,
});
const kNotice = "Directory disconnected — imported names cleared. Your bot rules did not change; falling back to bot names and IDs.";

const render = (props = { accountId: "default" }) => {
  hooks.index = 0;
  return useDiscoveryImport(props);
};
const flush = async () => {
  for (let turn = 0; turn < 8; turn += 1) await Promise.resolve();
};
const mount = async (props) => {
  render(props);
  for (const [key, effect] of hooks.effects.splice(0)) {
    hooks.ran.add(key);
    effect();
  }
  await flush();
  return render(props);
};
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};
const problem = (status, code, title, detail) => Object.assign(new Error(title), { status, code, problem: { status, code, title, detail } });

beforeEach(() => {
  hooks.values = [];
  hooks.index = 0;
  hooks.effects = [];
  hooks.ran = new Set();
  vi.mocked(fetchTelegramDiscoveryImport).mockReset();
  vi.mocked(importTelegramDiscoverySnapshot).mockReset();
  vi.mocked(clearTelegramDiscoveryImport).mockReset();
});

describe("useDiscoveryImport", () => {
  it("starts closed and reads what the server still holds for the page's bot account", async () => {
    vi.mocked(fetchTelegramDiscoveryImport).mockResolvedValue(listOf([kForum]));
    expect(render({ accountId: "ops-bot" })).toMatchObject({ open: false, loaded: false, loading: true, data: null });
    const state = await mount({ accountId: "ops-bot" });
    expect(fetchTelegramDiscoveryImport).toHaveBeenCalledTimes(1);
    expect(fetchTelegramDiscoveryImport).toHaveBeenCalledWith({ accountId: "ops-bot", q: "", page: 1, pageSize: 5, topicsPageSize: 0 });
    expect(state).toMatchObject({ open: false, loaded: true, loading: false, listError: null });
    expect(state.data.items.map((item) => item.chatId)).toEqual([kForum]);
  });

  it("keeps a failed first read as a failure, never as nothing imported, and retries", async () => {
    vi.mocked(fetchTelegramDiscoveryImport).mockRejectedValueOnce(problem(503, "rules_unreadable", "The group rules file cannot be read"));
    let state = await mount();
    expect(state).toMatchObject({ loaded: false, loading: false, data: null });
    expect(state.listError.problem.title).toBe("The group rules file cannot be read");
    vi.mocked(fetchTelegramDiscoveryImport).mockResolvedValue(listOf([kForum]));
    await state.retry();
    state = render();
    expect(state).toMatchObject({ loaded: true, listError: null });
    expect(state.data.items).toHaveLength(1);
  });

  it("refuses a file over 1 MiB in words without reading or sending it", async () => {
    vi.mocked(fetchTelegramDiscoveryImport).mockResolvedValue(kEmpty);
    let state = await mount();
    const text = vi.fn();
    await state.chooseFile({ name: "big.json", size: 1024 * 1024 + 1, text });
    state = render();
    expect(text).not.toHaveBeenCalled();
    expect(state.file).toBe(null);
    expect(state.fileError).toContain("over the 1 MiB limit");
    await state.runImport();
    expect(importTelegramDiscoverySnapshot).not.toHaveBeenCalled();
    await state.chooseFile({ name: "bad.json", size: 5, text: async () => "{nope" });
    expect(render().fileError).toContain("not valid JSON");
  });

  it("imports the chosen file once, closes the form and lists what the server now holds", async () => {
    vi.mocked(fetchTelegramDiscoveryImport).mockResolvedValueOnce(kEmpty).mockResolvedValue(listOf([kForum, "-990001007"]));
    vi.mocked(importTelegramDiscoverySnapshot).mockResolvedValue({ ok: true, action: "imported", counts: { groups: 2, topics: 125 }, displayOnly: true });
    let state = await mount();
    state.setOpen(true);
    state = render();
    expect(state.open).toBe(true);
    const snapshot = { schemaVersion: 1, grantId: kGrant, groups: [] };
    await state.chooseFile({ name: "directory.json", size: 64, text: async () => JSON.stringify(snapshot) });
    state = render();
    expect(state.file).toMatchObject({ name: "directory.json", size: 64, snapshot });
    await state.runImport();
    state = render();
    expect(importTelegramDiscoverySnapshot).toHaveBeenCalledTimes(1);
    expect(importTelegramDiscoverySnapshot).toHaveBeenCalledWith({ accountId: "default", snapshot });
    expect(state).toMatchObject({ open: false, importing: false, importError: null, file: null });
    expect(state.importResult.counts).toEqual({ groups: 2, topics: 125 });
    expect(state.data.items.map((item) => item.chatId)).toEqual([kForum, "-990001007"]);
  });

  it("keeps the last list and the chosen file when the server refuses an import, and shows its problem", async () => {
    vi.mocked(fetchTelegramDiscoveryImport).mockResolvedValue(listOf([kForum]));
    vi.mocked(importTelegramDiscoverySnapshot).mockRejectedValue(problem(413, "payload_too_large", "The imported snapshot exceeds the size limit", "groups exceeds maximum count of 1000"));
    let state = await mount();
    state.setOpen(true);
    await state.chooseFile({ name: "many.json", size: 64, text: async () => "{}" });
    state = render();
    await state.runImport();
    state = render();
    expect(state.importError.problem).toMatchObject({ status: 413, title: "The imported snapshot exceeds the size limit", detail: "groups exceeds maximum count of 1000" });
    expect(state).toMatchObject({ open: true, importing: false, importResult: null });
    expect(state.file.name).toBe("many.json");
    expect(state.data.items.map((item) => item.chatId)).toEqual([kForum]);
    expect(fetchTelegramDiscoveryImport).toHaveBeenCalledTimes(1);
  });

  it("searches on the server from page one, pages, and lets only the latest answer land", async () => {
    vi.mocked(fetchTelegramDiscoveryImport).mockResolvedValue(listOf([kForum, "-990001007"]));
    let state = await mount();
    const slow = deferred();
    const fast = deferred();
    vi.mocked(fetchTelegramDiscoveryImport).mockReturnValueOnce(slow.promise).mockReturnValueOnce(fast.promise);
    const first = state.search("Quar");
    const second = state.search("Quarterly");
    expect(vi.mocked(fetchTelegramDiscoveryImport).mock.calls.at(-1)[0]).toEqual({ accountId: "default", q: "Quarterly", page: 1, pageSize: 5, topicsPageSize: 0 });
    fast.resolve(listOf(["-990001007"], { filters: { q: "quarterly" } }));
    slow.resolve(listOf([kForum, "-990001007"], { filters: { q: "quar" } }));
    await Promise.all([first, second]);
    state = render();
    expect(state.q).toBe("Quarterly");
    expect(state.data.items.map((item) => item.chatId)).toEqual(["-990001007"]);
    expect(state.data.pagination.total).toBe(1);
    await state.goToPage(2);
    expect(vi.mocked(fetchTelegramDiscoveryImport).mock.calls.at(-1)[0]).toMatchObject({ q: "Quarterly", page: 2 });
  });

  it("loads one forum's topics on demand, pages them with topicsPage, and keeps other rows untouched", async () => {
    vi.mocked(fetchTelegramDiscoveryImport).mockResolvedValue(listOf([kForum]));
    let state = await mount();
    expect(state.topics).toEqual({});
    const topicsPage = (page, ids) => ({
      ...kEmpty,
      items: [{ chatId: kForum, grantId: kGrant, topics: ids.map((topicId) => ({ topicId, title: "Topic " + topicId })), topicsPagination: { page, pageSize: 50, total: 125, totalPages: 3, hasMore: page < 3, nextPage: page < 3 ? page + 1 : null } }],
    });
    vi.mocked(fetchTelegramDiscoveryImport).mockResolvedValueOnce(topicsPage(1, [1, 2]));
    await state.toggleTopics(kForum, kGrant);
    expect(vi.mocked(fetchTelegramDiscoveryImport).mock.calls.at(-1)[0]).toEqual({ accountId: "default", chatId: kForum, grantId: kGrant, topicsPage: 1, topicsPageSize: 50 });
    state = render();
    expect(state.topics[kForum]).toMatchObject({ open: true, loading: false, error: null });
    expect(state.topics[kForum].items.map((topic) => topic.topicId)).toEqual([1, 2]);
    vi.mocked(fetchTelegramDiscoveryImport).mockResolvedValueOnce(topicsPage(3, [101, 125]));
    await state.loadTopics(kForum, kGrant, 3);
    expect(vi.mocked(fetchTelegramDiscoveryImport).mock.calls.at(-1)[0]).toMatchObject({ chatId: kForum, topicsPage: 3, topicsPageSize: 50 });
    state = render();
    expect(state.topics[kForum].pagination).toMatchObject({ page: 3, hasMore: false });
    expect(state.topics[kForum].items.map((topic) => topic.topicId)).toEqual([101, 125]);
    vi.mocked(fetchTelegramDiscoveryImport).mockRejectedValueOnce(new Error("The server did not answer"));
    await state.loadTopics(kForum, kGrant, 2);
    state = render();
    expect(state.topics[kForum].error.message).toBe("The server did not answer");
    expect(state.topics[kForum].items.map((topic) => topic.topicId)).toEqual([101, 125]);
    expect(state.data.items.map((item) => item.chatId)).toEqual([kForum]);
    await state.toggleTopics(kForum, kGrant);
    expect(render().topics[kForum].open).toBe(false);
  });

  it("clears with one DELETE, shows the server's notice and reads the now-empty list", async () => {
    vi.mocked(fetchTelegramDiscoveryImport).mockResolvedValueOnce(listOf([kForum])).mockResolvedValue(kEmpty);
    vi.mocked(clearTelegramDiscoveryImport).mockResolvedValue({ ok: true, displayOnly: true, purged: true, purgedGrants: 1, remainingGrants: 0, notice: kNotice });
    let state = await mount();
    await state.clear();
    state = render();
    expect(clearTelegramDiscoveryImport).toHaveBeenCalledTimes(1);
    expect(clearTelegramDiscoveryImport).toHaveBeenCalledWith({ accountId: "default" });
    expect(state).toMatchObject({ clearing: false, clearError: null, notice: kNotice });
    expect(state.data.grants).toEqual([]);
  });

  it("keeps the last-known list when a later read or a clear fails", async () => {
    vi.mocked(fetchTelegramDiscoveryImport).mockResolvedValue(listOf([kForum]));
    let state = await mount();
    vi.mocked(fetchTelegramDiscoveryImport).mockRejectedValueOnce(problem(503, "config_unreadable", "openclaw.json cannot be read"));
    await state.search("ops");
    state = render();
    expect(state.listError.problem.title).toBe("openclaw.json cannot be read");
    expect(state).toMatchObject({ loaded: true, loading: false });
    expect(state.data.items.map((item) => item.chatId)).toEqual([kForum]);
    vi.mocked(clearTelegramDiscoveryImport).mockRejectedValue(problem(403, "humans_only", "Only a signed-in person can change Telegram group rules"));
    await state.clear();
    state = render();
    expect(state.clearError.problem.code).toBe("humans_only");
    expect(state.notice).toBe("");
    expect(state.data.items.map((item) => item.chatId)).toEqual([kForum]);
  });
});
