import { describe, expect, it } from "vitest";
import { buildRelayHeadline, isWaitingConversation } from "../../lib/public/js/components/relay-tab/headline-model.js";

const ready = { enabled: true, phase: "ready", bridge: { failure: null } };
const answered = (id) => ({ id, lastStatus: "answered" });

describe("Relay page headline", () => {
  it("says Loading until the status arrives, and names a status read that failed", () => {
    expect(buildRelayHeadline()).toBe("Loading…");
    expect(buildRelayHeadline({ statusError: new Error("403") })).toBe("Couldn't load the relay status.");
  });

  it("names a failed status read even when an earlier status is still loaded", () => {
    expect(buildRelayHeadline({ status: ready, statusError: new Error("boom"), conversations: [answered("a")] })).toBe(
      "Couldn't load the relay status.",
    );
  });

  it("says a ready relay whose bridge is failing is not answering", () => {
    expect(buildRelayHeadline({ status: { ...ready, bridge: { failure: "session list failed" } }, conversations: [answered("a")] })).toBe(
      "Relay is not answering messages.",
    );
  });

  it("does not count conversations it could not load or is still loading", () => {
    expect(buildRelayHeadline({ status: ready, listError: new Error("500"), conversations: [] })).toBe(
      "Relay is ready, but its conversations didn't load.",
    );
    expect(buildRelayHeadline({ status: ready, listLoading: true })).toBe("Relay is ready.");
  });

  it("counts the rows still on the page after a refresh fails, and says they may be out of date", () => {
    const rows = [answered("a"), { id: "b", lastStatus: "dispatched" }];
    expect(buildRelayHeadline({ status: ready, listError: new Error("502"), conversations: rows })).toBe(
      "Relay is ready. Two conversations, one waiting. The last refresh failed, so this may be out of date.",
    );
    expect(buildRelayHeadline({ status: ready, listError: new Error("502"), conversations: rows, hasMore: true })).toBe(
      "Relay is ready. More than 2 conversations; one of the newest 2 waiting. The last refresh failed, so this may be out of date.",
    );
    expect(buildRelayHeadline({ status: ready, listError: new Error("502"), conversations: rows, filtered: true })).toBe(
      "Relay is ready. Showing the conversations that match your filters. The last refresh failed, so this may be out of date.",
    );
  });

  it("counts a conversation as waiting only when the bridge has not answered its last message", () => {
    expect(isWaitingConversation({ lastStatus: "answered" })).toBe(false);
    expect(isWaitingConversation({ lastStatus: null })).toBe(false);
    expect(isWaitingConversation({ lastStatus: "replying" })).toBe(true);
    expect(isWaitingConversation({ lastStatus: "hop_limit" })).toBe(true);
  });
});
