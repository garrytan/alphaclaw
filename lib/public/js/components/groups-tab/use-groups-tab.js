import { useEffect, useState } from "preact/hooks";
import { usePolling } from "../../hooks/usePolling.js";
import { fetchTelegramGroups } from "../../lib/api.js";
import { hasPendingActivation } from "./model.js";

const kIdlePollMs = 10000;
const kPendingPollMs = 2500;

export const useGroupsTab = ({ accountId = "default" } = {}) => {
  const cacheKey = "/api/telegram/groups?accountId=" + encodeURIComponent(accountId);
  const [fastPoll, setFastPoll] = useState(false);
  const poll = usePolling(() => fetchTelegramGroups({ accountId }), fastPoll ? kPendingPollMs : kIdlePollMs, { cacheKey });
  const pending = hasPendingActivation(poll.data);
  useEffect(() => {
    setFastPoll(pending);
  }, [pending]);
  return {
    data: poll.data || null,
    error: poll.error || null,
    refresh: poll.refresh,
  };
};
