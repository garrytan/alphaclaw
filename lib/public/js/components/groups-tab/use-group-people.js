import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { cachedFetch } from "../../lib/api-cache.js";
import { fetchTelegramGroupPeople, telegramGroupPeopleUrl } from "../../lib/api/telegram-group-people.js";

// The people one group offers, read once when the picker opens. Keyed by
// the full URL; the latest request wins, so a slow answer for another group
// never lands here.
export const useGroupPeople = ({ groupId, accountId = "default", enabled = true } = {}) => {
  const [state, setState] = useState({ loading: Boolean(enabled), error: null, people: null });
  const requestRef = useRef(0);
  const load = useCallback(
    ({ force = false } = {}) => {
      if (!enabled || !groupId) return;
      const request = ++requestRef.current;
      setState((current) => ({ ...current, loading: true, error: null }));
      cachedFetch(telegramGroupPeopleUrl(groupId, { accountId }), () => fetchTelegramGroupPeople(groupId, { accountId }), {
        force,
        maxAgeMs: 0,
        staleWhileRevalidate: false,
      })
        .then((data) => {
          if (request !== requestRef.current) return;
          setState({ loading: false, error: null, people: Array.isArray(data?.people) ? data.people : [] });
        })
        .catch((error) => {
          if (request !== requestRef.current) return;
          setState({ loading: false, error, people: null });
        });
    },
    [groupId, accountId, enabled],
  );
  useEffect(() => {
    load();
    return () => {
      requestRef.current += 1;
    };
  }, [groupId, accountId, enabled]);
  return { ...state, retry: () => load({ force: true }) };
};
