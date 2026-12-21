import { useEffect, useRef, useState } from "preact/hooks";
import { usePolling } from "../../hooks/usePolling.js";
import { fetchTelegramGroups, refreshTelegramGroupNames } from "../../lib/api.js";
import { hasPendingActivation, namesLookupContinues, unansweredNameIds, uncheckedNameIds } from "./model.js";

const kIdlePollMs = 10000;
const kPendingPollMs = 2500;
const kMaxNameBatches = 40;
const kNamesIdle = { busy: false, outcome: null, problem: null, retryAfterSeconds: null };

export const useGroupsTab = ({ accountId = "default" } = {}) => {
  const cacheKey = "/api/telegram/groups?accountId=" + encodeURIComponent(accountId);
  const [fastPoll, setFastPoll] = useState(false);
  const poll = usePolling(() => fetchTelegramGroups({ accountId }), fastPoll ? kPendingPollMs : kIdlePollMs, { cacheKey });
  const pending = hasPendingActivation(poll.data);
  useEffect(() => {
    setFastPoll(pending);
  }, [pending]);

  // Group names (part 1a). The list poll never calls Telegram; a lookup
  // starts on its own only when a group with no answer yet shows up that the
  // page has not asked about, it asks about those groups alone, and otherwise
  // a lookup starts only when the owner taps "Refresh names". The server looks
  // up a bounded batch per request, so one lookup asks for batch after batch
  // until nothing is owed or Telegram stops answering; a group left without
  // an answer is not asked about again on its own. The page remembers a group
  // it asked about until the server holds an answer for it or the group
  // leaves the list, so the end of a wait Telegram asked for starts no lookup
  // for it. The latest lookup wins, no automatic lookup starts while one is
  // running, and leaving the page drops the one in progress. The route starts
  // this page afresh for each bot account.
  const [names, setNames] = useState(kNamesIdle);
  const namesRequest = useRef(0);
  const askedIds = useRef(null);
  const lookUpNames = async ({ manual = false, groupIds = null } = {}) => {
    const request = ++namesRequest.current;
    setNames((prev) => ({ ...prev, busy: true, problem: null }));
    try {
      let result = await refreshTelegramGroupNames({ accountId, groupIds, manual });
      for (let batch = 1; batch < kMaxNameBatches && request === namesRequest.current && namesLookupContinues(result); batch += 1) {
        poll.refresh({ force: true });
        result = await refreshTelegramGroupNames({ accountId, groupIds, manual: false });
      }
      if (request !== namesRequest.current) return;
      setNames({ busy: false, outcome: result?.outcome || "ok", problem: null, retryAfterSeconds: result?.retryAfterSeconds || null });
      poll.refresh({ force: true });
    } catch (error) {
      if (request !== namesRequest.current) return;
      setNames({ busy: false, outcome: null, problem: error?.problem || { title: String(error?.message || error) }, retryAfterSeconds: null });
    }
  };
  const unchecked = uncheckedNameIds(poll.data);
  const unanswered = unansweredNameIds(poll.data);
  const namesKey = accountId + "|" + unchecked.join(",") + "|" + unanswered.join(",");
  useEffect(() => {
    if (names.busy) return;
    const asked = new Set(askedIds.current || []);
    const fresh = unchecked.filter((groupId) => !asked.has(groupId));
    for (const groupId of fresh) asked.add(groupId);
    askedIds.current = unanswered.filter((groupId) => asked.has(groupId));
    if (fresh.length) lookUpNames({ groupIds: fresh });
  }, [namesKey, names.busy]);
  useEffect(
    () => () => {
      namesRequest.current += 1;
    },
    [],
  );

  return {
    data: poll.data || null,
    error: poll.error || null,
    refresh: poll.refresh,
    names,
    refreshNames: () => lookUpNames({ manual: true }),
  };
};
