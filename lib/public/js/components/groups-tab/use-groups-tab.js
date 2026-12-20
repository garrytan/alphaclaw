import { useEffect, useRef, useState } from "preact/hooks";
import { usePolling } from "../../hooks/usePolling.js";
import { fetchTelegramGroups, refreshTelegramGroupNames } from "../../lib/api.js";
import { hasPendingActivation, namesLookupContinues, uncheckedNameIds } from "./model.js";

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

  // Group names (part 1a). The list poll never calls Telegram; names are
  // asked for once per set of groups that have no answer yet, and again only
  // when the owner taps "Refresh names". The server looks up a bounded batch
  // per request, so one lookup asks for batch after batch until nothing is
  // owed. The latest lookup wins, and no automatic lookup starts while one
  // is running.
  const [names, setNames] = useState(kNamesIdle);
  const namesRequest = useRef(0);
  const askedFor = useRef("");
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
  const uncheckedKey = unchecked.length ? accountId + "|" + unchecked.join(",") : "";
  useEffect(() => {
    if (names.busy) return;
    if (!uncheckedKey) {
      askedFor.current = "";
      return;
    }
    if (askedFor.current === uncheckedKey) return;
    askedFor.current = uncheckedKey;
    lookUpNames({ groupIds: unchecked });
  }, [uncheckedKey, names.busy]);

  return {
    data: poll.data || null,
    error: poll.error || null,
    refresh: poll.refresh,
    names,
    refreshNames: () => lookUpNames({ manual: true }),
  };
};
