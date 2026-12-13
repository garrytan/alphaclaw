import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearApiCache, getCached } from "../../lib/public/js/lib/api-cache.js";
import { useCachedFetch } from "../../lib/public/js/hooks/use-cached-fetch.js";
import { buildChannelRows } from "../../lib/public/js/components/home/model.js";
import { createReadHost, deferred } from "./mounted-read-helpers.js";

const kChannelAccountsKey = "/api/channels/accounts";
let createChannelGate;

vi.mock("../../lib/public/js/lib/channel-create-operation.js", () => ({
  createChannelAccountWithProgress: vi.fn(() => createChannelGate.promise),
}));

import {
  __resetChannelCreateStoreForTests,
  startChannelCreate,
} from "../../lib/public/js/components/channels/create-progress/store.js";

let host;
beforeEach(() => {
  clearApiCache();
  __resetChannelCreateStoreForTests();
  createChannelGate = deferred();
  host = createReadHost();
  vi.stubGlobal("document", host.document);
});

afterEach(async () => {
  await host.unmount();
  clearApiCache();
  __resetChannelCreateStoreForTests();
  vi.unstubAllGlobals();
});

const homeChannelsProbe = (fetcher, { enabled = true } = {}) => ({
  id: "home",
  useRead: useCachedFetch,
  args: [kChannelAccountsKey, fetcher, { enabled, maxAgeMs: 30_000 }],
});

describe("frontend/home channel-accounts freshness after channel add", () => {
  it("supersedes a cold pre-settlement read and refreshes mounted Home with the new channel", async () => {
    const oldGet = deferred();
    const freshGet = deferred();
    const fetchAccounts = vi.fn()
      .mockReturnValueOnce(oldGet.promise)
      .mockReturnValueOnce(freshGet.promise);

    // 1. Start adding Slack on Channels, then navigate to Home while the add runs.
    const createPromise = startChannelCreate({ provider: "slack", name: "Slack" });
    await host.render([homeChannelsProbe(fetchAccounts, { enabled: true })]);
    await host.settle();
    expect(fetchAccounts).toHaveBeenCalledTimes(1);

    // 2. The channel add finishes while Home's first GET is still in flight.
    await host.settle(async () => {
      createChannelGate.resolve({ ok: true, channel: "slack" });
      await createPromise;
    });
    expect(fetchAccounts).toHaveBeenCalledTimes(2);

    // 3. The old pre-add GET resolves late with an empty list — must not commit.
    await host.settle(() => oldGet.resolve({ channels: [] }));
    expect(getCached(kChannelAccountsKey)).toBe(null);
    expect(
      buildChannelRows({
        accounts: host.result("home").data?.channels,
        channels: { slack: { status: "paired" } },
      }),
    ).toEqual([]);

    // 4. The post-settlement GET resolves with Slack — Home displays it immediately
    //    and remounting within 30s keeps showing it without reverting to empty.
    await host.settle(() =>
      freshGet.resolve({
        channels: [{ channel: "slack", accounts: [{ id: "default" }] }],
      }),
    );
    const rows = buildChannelRows({
      accounts: host.result("home").data?.channels,
      channels: { slack: { status: "paired" } },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ key: "slack", label: "Slack" });

    // Remount Home within 30s — warm cache holds the post-add channel.
    await host.unmount();
    await host.render([homeChannelsProbe(fetchAccounts, { enabled: true })]);
    await host.settle();
    expect(fetchAccounts).toHaveBeenCalledTimes(2);
    expect(
      buildChannelRows({
        accounts: host.result("home").data?.channels,
        channels: { slack: { status: "paired" } },
      }),
    ).toHaveLength(1);
  });

  it("preserves last-known Home channel rows if the post-settlement refresh fails", async () => {
    const initialAccounts = {
      channels: [{ channel: "telegram", accounts: [{ id: "default" }] }],
    };
    const fetchAccounts = vi.fn()
      .mockResolvedValueOnce(initialAccounts)
      .mockRejectedValueOnce(Object.assign(new Error("gateway restarting"), { status: 503 }))
      .mockResolvedValueOnce({
        channels: [
          { channel: "telegram", accounts: [{ id: "default" }] },
          { channel: "slack", accounts: [{ id: "default" }] },
        ],
      });

    // Home already displays Telegram.
    await host.render([homeChannelsProbe(fetchAccounts, { enabled: true })]);
    await host.settle();
    expect(
      buildChannelRows({
        accounts: host.result("home").data?.channels,
        channels: { telegram: { status: "paired" } },
      }),
    ).toHaveLength(1);

    // Channel add settles, post-settlement refresh hits transient 503.
    const createPromise = startChannelCreate({ provider: "slack", name: "Slack" });
    await host.settle(async () => {
      createChannelGate.resolve({ ok: true, channel: "slack" });
      await createPromise;
    });
    expect(fetchAccounts).toHaveBeenCalledTimes(2);

    // Telegram row stays visible despite the 503.
    expect(
      buildChannelRows({
        accounts: host.result("home").data?.channels,
        channels: { telegram: { status: "paired" } },
      }),
    ).toHaveLength(1);
    expect(host.result("home").error?.status).toBe(503);

    // Remount retries (entry is still stale) and converges to both channels.
    await host.unmount();
    await host.render([homeChannelsProbe(fetchAccounts, { enabled: true })]);
    await host.settle();
    expect(fetchAccounts).toHaveBeenCalledTimes(3);
    expect(
      buildChannelRows({
        accounts: host.result("home").data?.channels,
        channels: { telegram: { status: "paired" }, slack: { status: "paired" } },
      }),
    ).toHaveLength(2);
  });
});
