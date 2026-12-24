import { usePolling } from "../../hooks/usePolling.js";
import { fetchRelayRemote, fetchRelayRuns, fetchRelayStatus } from "../../lib/api.js";

export const useRelayTab = () => {
  const statusPoll = usePolling(() => fetchRelayStatus(), 5000, { cacheKey: "/api/relay/status" });
  const runsPoll = usePolling(() => fetchRelayRuns({ limit: 50 }), 5000, { cacheKey: "/api/relay/runs?limit=50" });
  const remotePoll = usePolling(() => fetchRelayRemote(), 15000, { cacheKey: "/api/relay/remote" });
  return {
    remote: remotePoll.data || null,
    remoteError: remotePoll.error,
    status: statusPoll.data || null,
    statusError: statusPoll.error,
    runs: runsPoll.data?.runs || [],
    runsError: runsPoll.error,
    refresh: () => {
      statusPoll.refresh();
      runsPoll.refresh();
      remotePoll.refresh();
    },
  };
};
