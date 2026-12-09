import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import {
  fetchWebhookRequest,
  fetchWebhookRequests,
} from "../../../lib/api.js";
import { usePolling } from "../../../hooks/usePolling.js";
import { showToast } from "../../toast.js";

export const useRequestHistory = ({
  selectedHookName = "",
  refreshNonce = 0,
}) => {
  const [statusFilter, setStatusFilter] = useState("all");
  const [expandedRows, setExpandedRows] = useState(() => new Set());
  const [debugLoadingRequestId, setDebugLoadingRequestId] = useState(null);
  const [debugRequest, setDebugRequest] = useState(null);

  const requestsPoll = usePolling(
    async () => {
      if (!selectedHookName) return { requests: [] };
      const data = await fetchWebhookRequests(selectedHookName, {
        limit: 25,
        offset: 0,
        status: statusFilter,
      });
      return data;
    },
    5000,
    { enabled: !!selectedHookName },
  );

  const requests = requestsPoll.data?.requests || [];

  // usePolling already fetches on mount; only a nonce *change* (test webhook
  // sent) warrants an extra out-of-band refresh.
  const lastRefreshNonceRef = useRef(refreshNonce);
  useEffect(() => {
    if (lastRefreshNonceRef.current === refreshNonce) return;
    lastRefreshNonceRef.current = refreshNonce;
    if (!selectedHookName) return;
    requestsPoll.refresh();
  }, [refreshNonce, requestsPoll.refresh, selectedHookName]);

  const handleRequestRowToggle = useCallback((id, isOpen) => {
    setExpandedRows((prev) => {
      const next = new Set(prev);
      if (isOpen) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  const handleSetStatusFilter = useCallback(
    (filter) => {
      setStatusFilter(filter);
      setExpandedRows(new Set());
      setTimeout(() => requestsPoll.refresh(), 0);
    },
    [requestsPoll.refresh],
  );

  const resetState = useCallback(() => {
    setStatusFilter("all");
    setExpandedRows(new Set());
    setDebugRequest(null);
    setDebugLoadingRequestId(null);
  }, []);

  const handleCopyRequestField = useCallback(async (value, label) => {
    try {
      await navigator.clipboard.writeText(String(value || ""));
      showToast(`${label} copied`, "success");
    } catch {
      showToast(
        `Could not copy ${String(label || "value").toLowerCase()}`,
        "error",
      );
    }
  }, []);

  const handleAskAgentToDebug = useCallback(
    async (item) => {
      if (!selectedHookName || !item?.id || debugLoadingRequestId === item.id)
        return;
      try {
        setDebugLoadingRequestId(item.id);
        const data = await fetchWebhookRequest(selectedHookName, item.id);
        setDebugRequest(data?.request || item);
      } catch (err) {
        showToast(err.message || "Could not load webhook request details", "error");
      } finally {
        setDebugLoadingRequestId(null);
      }
    },
    [debugLoadingRequestId, selectedHookName],
  );

  return {
    state: {
      requests,
      statusFilter,
      expandedRows,
      debugLoadingRequestId,
      debugRequest,
    },
    actions: {
      refreshRequests: requestsPoll.refresh,
      handleRequestRowToggle,
      handleSetStatusFilter,
      handleCopyRequestField,
      handleAskAgentToDebug,
      setDebugRequest,
      resetState,
    },
  };
};
