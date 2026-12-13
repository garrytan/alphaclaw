import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "preact/hooks";
import {
  deleteWebhook,
  fetchAgents,
  fetchWebhookDetail,
  rotateWebhookOauthCallback,
  sendWebhookRequest,
  updateWebhookDestination,
} from "../../../lib/api.js";
import { invalidateCache } from "../../../lib/api-cache.js";
import {
  useDestinationSessionSelection,
} from "../../../hooks/use-destination-session-selection.js";
import { useCachedFetch } from "../../../hooks/use-cached-fetch.js";
import {
  getAgentIdFromSessionKey,
  getSessionRowKey,
} from "../../../lib/session-keys.js";
import { showToast } from "../../toast.js";
import { formatAgentFallbackName } from "../helpers.js";
import { getSendTestDisabledReason, substituteHookToken } from "../own-token.js";

const getWebhookDestination = (webhook = null) => {
  const channel = String(webhook?.channel || "").trim();
  const to = String(webhook?.to || "").trim();
  if (!channel || !to) return null;
  const agentId = String(webhook?.agentId || "").trim();
  return {
    channel,
    to,
    ...(agentId ? { agentId } : {}),
  };
};

const findDestinationSessionKey = (sessions = [], webhook = null) => {
  const destination = getWebhookDestination(webhook);
  if (!destination) return "";
  const destinationAgentId = String(destination?.agentId || "").trim();
  const matchingSession = sessions.find((sessionRow) => {
    const channel = String(sessionRow?.replyChannel || "").trim();
    const to = String(sessionRow?.replyTo || "").trim();
    const agentId = getAgentIdFromSessionKey(getSessionRowKey(sessionRow));
    const agentMatches = destinationAgentId ? agentId === destinationAgentId : true;
    return (
      channel === destination.channel &&
      to === destination.to &&
      agentMatches
    );
  });
  return String(matchingSession?.key || "").trim();
};

const areDestinationsEqual = (left = null, right = null) => {
  if (!left && !right) return true;
  if (!left || !right) return false;
  return (
    String(left.channel || "").trim() === String(right.channel || "").trim() &&
    String(left.to || "").trim() === String(right.to || "").trim() &&
    String(left.agentId || "").trim() === String(right.agentId || "").trim()
  );
};

export const useWebhookDetail = ({
  selectedHookName = "",
  ownToken = "",
  onForgetOwnToken = () => {},
  onBackToList = () => {},
  onRestartRequired = () => {},
  onTestWebhookSent = () => {},
}) => {
  const [authMode, setAuthMode] = useState("headers");
  const [deleting, setDeleting] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [deleteTransformDir, setDeleteTransformDir] = useState(true);
  const [rotatingOauthCallback, setRotatingOauthCallback] = useState(false);
  const [showRotateOauthConfirm, setShowRotateOauthConfirm] = useState(false);
  const [sendingTestWebhook, setSendingTestWebhook] = useState(false);
  const [savingDestination, setSavingDestination] = useState(false);

  const detailCacheKey = useMemo(
    () => `/api/webhooks/${encodeURIComponent(String(selectedHookName || ""))}`,
    [selectedHookName],
  );
  const detailFetchState = useCachedFetch(
    detailCacheKey,
    async () => {
      if (!selectedHookName) return null;
      const data = await fetchWebhookDetail(selectedHookName);
      return data.webhook || null;
    },
    {
      enabled: !!selectedHookName,
      maxAgeMs: 15000,
    },
  );
  const agentsFetchState = useCachedFetch("/api/agents", fetchAgents, {
    enabled: true,
    maxAgeMs: 30000,
  });

  const agents = Array.isArray(agentsFetchState.data?.agents)
    ? agentsFetchState.data.agents
    : [];
  const agentNameById = useMemo(
    () =>
      new Map(
        agents.map((agent) => [
          String(agent?.id || "").trim(),
          String(agent?.name || "").trim() || formatAgentFallbackName(agent?.id),
        ]),
      ),
    [agents],
  );

  const selectedWebhook = detailFetchState.data;
  const isWebhookLoading = !!selectedHookName && detailFetchState.loading;
  const webhookLoadError = detailFetchState.error;
  const selectedWebhookManaged = Boolean(selectedWebhook?.managed);
  const selectedDeliveryAgentId =
    String(selectedWebhook?.agentId || "main").trim() || "main";
  const selectedDeliveryAgentName =
    agentNameById.get(selectedDeliveryAgentId) ||
    formatAgentFallbackName(selectedDeliveryAgentId);
  const selectedDeliveryChannel =
    String(selectedWebhook?.channel || "last").trim() || "last";
  const destinationResetKey = useMemo(
    () =>
      [
        selectedHookName,
        selectedWebhook?.agentId,
        selectedWebhook?.channel,
        selectedWebhook?.to,
      ]
        .map((value) => String(value || "").trim())
        .join("|"),
    [
      selectedHookName,
      selectedWebhook?.agentId,
      selectedWebhook?.channel,
      selectedWebhook?.to,
    ],
  );
  const {
    sessions: selectableSessions,
    loading: loadingDestinationSessions,
    error: destinationLoadError,
    destinationSessionKey,
    setDestinationSessionKey,
    selectedDestination,
  } = useDestinationSessionSelection({
    enabled: !!selectedHookName && !selectedWebhookManaged,
    resetKey: destinationResetKey,
  });

  const webhookUrl = selectedWebhook?.fullUrl || `.../hooks/${selectedHookName}`;
  const oauthCallbackUrl = String(selectedWebhook?.oauthCallbackUrl || "").trim();
  const hasOauthCallback = !!oauthCallbackUrl;
  const oauthCallbackTestUrl = useMemo(() => {
    if (!hasOauthCallback) return "";
    try {
      const url = new URL(oauthCallbackUrl);
      if (!url.searchParams.has("code")) {
        url.searchParams.set("code", "TEST_AUTH_CODE");
      }
      if (!url.searchParams.has("state")) {
        url.searchParams.set("state", "TEST_STATE");
      }
      return url.toString();
    } catch {
      const separator = oauthCallbackUrl.includes("?") ? "&" : "?";
      return `${oauthCallbackUrl}${separator}code=TEST_AUTH_CODE&state=TEST_STATE`;
    }
  }, [hasOauthCallback, oauthCallbackUrl]);
  const webhookUrlWithQueryToken = substituteHookToken(
    selectedWebhook?.queryStringUrl ||
      `${webhookUrl}${webhookUrl.includes("?") ? "&" : "?"}token=<WEBHOOK_TOKEN>`,
    ownToken,
    { encode: true },
  );

  const derivedTokenFromQuery = useMemo(() => {
    try {
      const parsed = new URL(webhookUrlWithQueryToken);
      return String(parsed.searchParams.get("token") || "").trim();
    } catch {
      return "";
    }
  }, [webhookUrlWithQueryToken]);

  const authHeaderValue = substituteHookToken(
    selectedWebhook?.authHeaderValue ||
      (derivedTokenFromQuery
        ? `Authorization: Bearer ${derivedTokenFromQuery}`
        : "Authorization: Bearer <WEBHOOK_TOKEN>"),
    ownToken,
  );
  const bearerTokenValue = authHeaderValue.startsWith("Authorization: ")
    ? authHeaderValue.slice("Authorization: ".length)
    : authHeaderValue;

  const webhookTestPayload = useMemo(() => {
    if (
      String(selectedHookName || "")
        .trim()
        .toLowerCase() === "gmail"
    ) {
      return {
        payload: {
          account: "test@gmail.com",
          messages: [
            {
              id: "test-message-1",
              from: "alerts@example.com",
              to: ["test@gmail.com"],
              subject: "Test Gmail webhook event",
              snippet:
                "This is a simulated Gmail message payload for webhook testing.",
              receivedAt: new Date().toISOString(),
            },
          ],
        },
      };
    }
    return {
      source: "manual-test",
      message: `This is a test of the ${selectedHookName || "webhook"} webhook.`,
    };
  }, [selectedHookName]);

  const webhookTestPayloadJson = JSON.stringify(webhookTestPayload);
  const curlCommandHeaders =
    `curl -X POST "${webhookUrl}" ` +
    `-H "Content-Type: application/json" ` +
    `-H "${authHeaderValue}" ` +
    `-d '${webhookTestPayloadJson}'`;
  const curlCommandQuery =
    `curl -X POST "${webhookUrlWithQueryToken}" ` +
    `-H "Content-Type: application/json" ` +
    `-d '${webhookTestPayloadJson}'`;
  const curlCommandOauth = `curl -X GET "${oauthCallbackTestUrl}"`;

  const effectiveAuthMode = selectedWebhookManaged ? "headers" : authMode;
  const sendTestDisabledReason = getSendTestDisabledReason({
    preset: selectedWebhook?.ingress?.preset,
    hasOwnToken: !!ownToken,
    hasOauthCallback,
  });
  const activeCurlCommand = hasOauthCallback
    ? curlCommandOauth
    : effectiveAuthMode === "query"
      ? curlCommandQuery
      : curlCommandHeaders;

  const refreshDetail = useCallback(() => {
    // Fire-and-forget: each hook already records failures in its own error
    // state; an uncaught rejection here would only surface as noise.
    detailFetchState.refresh({ force: true }).catch(() => {});
    agentsFetchState.refresh({ force: true }).catch(() => {});
  }, [agentsFetchState.refresh, detailFetchState.refresh]);

  // Set once the user picks a destination manually; server-sync must not
  // clobber that unsaved choice until the stored destination actually changes
  // (destinationResetKey) or the save succeeds.
  const userSelectedDestinationRef = useRef(false);
  const hasLoadedWebhook = !!selectedWebhook;

  useEffect(() => {
    userSelectedDestinationRef.current = false;
  }, [destinationResetKey]);

  useEffect(() => {
    if (!selectedHookName || selectedWebhookManaged || !selectedWebhook) return;
    if (userSelectedDestinationRef.current) return;
    if (!Array.isArray(selectableSessions) || selectableSessions.length <= 0) {
      setDestinationSessionKey("");
      return;
    }
    const nextKey = findDestinationSessionKey(selectableSessions, selectedWebhook);
    setDestinationSessionKey(nextKey);
    // Keyed to destinationResetKey (value-based), NOT the selectedWebhook
    // object: a background refetch returns a new object with the same
    // destination and must not reset the select.
  }, [
    selectableSessions,
    selectedHookName,
    destinationResetKey,
    hasLoadedWebhook,
    selectedWebhookManaged,
    setDestinationSessionKey,
  ]);

  const handleSelectDestinationSession = useCallback(
    (key) => {
      userSelectedDestinationRef.current = true;
      setDestinationSessionKey(key);
    },
    [setDestinationSessionKey],
  );

  const currentDestination = useMemo(
    () => getWebhookDestination(selectedWebhook),
    [selectedWebhook],
  );
  const destinationDirty = useMemo(
    () => !areDestinationsEqual(currentDestination, selectedDestination),
    [currentDestination, selectedDestination],
  );

  const handleSaveDestination = useCallback(async () => {
    if (
      !selectedHookName ||
      selectedWebhookManaged ||
      savingDestination ||
      !destinationDirty
    ) {
      return;
    }
    setSavingDestination(true);
    try {
      const data = await updateWebhookDestination(selectedHookName, {
        destination: selectedDestination || null,
      });
      if (data?.restartRequired) {
        onRestartRequired(true);
      }
      if (data?.syncWarning) {
        showToast(`Updated. ${data.syncWarning}`, "warning");
      }
      showToast("Webhook destination updated", "success");
      userSelectedDestinationRef.current = false;
      refreshDetail();
    } catch (err) {
      showToast(err.message || "Could not update webhook destination", "error");
    } finally {
      setSavingDestination(false);
    }
  }, [
    destinationDirty,
    onRestartRequired,
    refreshDetail,
    savingDestination,
    selectedDestination,
    selectedHookName,
    selectedWebhookManaged,
  ]);

  const handleSendTestWebhook = useCallback(async () => {
    if (!selectedHookName || sendingTestWebhook || sendTestDisabledReason) return;
    setSendingTestWebhook(true);
    try {
      const errorMessage = hasOauthCallback
        ? await sendWebhookRequest(oauthCallbackTestUrl, { method: "GET" })
        : await sendWebhookRequest(
            effectiveAuthMode === "query" ? webhookUrlWithQueryToken : webhookUrl,
            {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                ...(effectiveAuthMode === "headers"
                  ? { Authorization: bearerTokenValue }
                  : {}),
              },
              body: webhookTestPayloadJson,
            },
          );
      if (errorMessage) {
        showToast(`Test webhook failed: ${errorMessage}`, "error");
        return;
      }
      showToast("Test webhook sent", "success");
    } catch (err) {
      showToast(err.message || "Could not send test webhook", "error");
    } finally {
      onTestWebhookSent();
      setSendingTestWebhook(false);
    }
  }, [
    bearerTokenValue,
    effectiveAuthMode,
    hasOauthCallback,
    oauthCallbackTestUrl,
    onTestWebhookSent,
    selectedHookName,
    sendTestDisabledReason,
    sendingTestWebhook,
    webhookTestPayloadJson,
    webhookUrl,
    webhookUrlWithQueryToken,
  ]);

  const handleDeleteConfirmed = useCallback(async () => {
    if (!selectedHookName || deleting) return;
    setDeleting(true);
    try {
      const data = await deleteWebhook(selectedHookName, {
        deleteTransformDir,
      });
      // Drop the deleted webhook's cached detail before navigating back (a
      // refetch would 404); re-opening the name later must start cold.
      invalidateCache(detailCacheKey);
      invalidateCache("/api/webhooks");
      if (data?.restartRequired) onRestartRequired(true);
      onForgetOwnToken();
      setShowDeleteConfirm(false);
      setDeleteTransformDir(true);
      onBackToList();
      const hasPartialCleanupFailure =
        data?.transformDirCleanupFailed === true ||
        data?.ingressCleanupFailed === true;
      if (data?.transformDirCleanupFailed === true) {
        const dirPath =
          String(data.transformDirPath || "").trim() ||
          `hooks/transforms/${selectedHookName}`;
        const reason = String(data.transformDirCleanupError || "").trim();
        const hasCleanupToken = Boolean(String(data.cleanupToken || "").trim());
        const actionText = hasCleanupToken
          ? "Remove the directory in Files or retry cleanup with cleanupToken via the webhooks API."
          : "Remove the directory manually in Files.";
        const cleanupWarning = `Webhook removed, but could not delete ${dirPath}${
          reason ? ` (${reason})` : ""
        }. ${actionText}`;
        showToast(cleanupWarning, "warning");
      }
      if (data?.ingressCleanupFailed === true) {
        const reason = String(data.ingressCleanupError || "").trim();
        showToast(
          `${
            data?.transformDirCleanupFailed === true
              ? "Could not clear webhook ingress settings"
              : "Webhook removed, but could not clear its ingress settings"
          }${reason ? ` (${reason})` : ""}.`,
          "warning",
        );
      }
      if (!hasPartialCleanupFailure) {
        showToast("Webhook removed", "success");
        if (data?.deletedTransformDir) {
          showToast("Transform directory deleted", "success");
        }
      }
      if (data?.syncWarning) {
        showToast(`Deleted. ${data.syncWarning}`, "warning");
      }
      agentsFetchState.refresh({ force: true }).catch(() => {});
    } catch (err) {
      showToast(err.message || "Could not delete webhook", "error");
    } finally {
      setDeleting(false);
    }
  }, [
    agentsFetchState.refresh,
    deleteTransformDir,
    deleting,
    detailCacheKey,
    onBackToList,
    onForgetOwnToken,
    onRestartRequired,
    selectedHookName,
  ]);

  // A newly issued secret replaces the token kept from the create answer, and
  // a preset change moves the URLs and the Send test rule, so refetch either way.
  const handleIngressChanged = useCallback(
    (data = null) => {
      if (data?.secret) onForgetOwnToken();
      refreshDetail();
    },
    [onForgetOwnToken, refreshDetail],
  );

  const handleRotateOauthCallback = useCallback(async () => {
    if (!selectedHookName || rotatingOauthCallback) return;
    setRotatingOauthCallback(true);
    try {
      await rotateWebhookOauthCallback(selectedHookName);
      showToast("OAuth callback rotated", "success");
      setShowRotateOauthConfirm(false);
      refreshDetail();
    } catch (err) {
      showToast(err.message || "Could not rotate OAuth callback", "error");
    } finally {
      setRotatingOauthCallback(false);
    }
  }, [refreshDetail, rotatingOauthCallback, selectedHookName]);

  return {
    state: {
      authMode,
      selectedWebhook,
      isWebhookLoading,
      webhookLoadError,
      selectedWebhookManaged,
      selectedDeliveryAgentName,
      selectedDeliveryChannel,
      selectableSessions,
      loadingDestinationSessions,
      destinationLoadError,
      destinationSessionKey,
      destinationDirty,
      savingDestination,
      webhookUrl,
      oauthCallbackUrl,
      hasOauthCallback,
      webhookUrlWithQueryToken,
      authHeaderValue,
      bearerTokenValue,
      effectiveAuthMode,
      activeCurlCommand,
      deleting,
      showDeleteConfirm,
      deleteTransformDir,
      rotatingOauthCallback,
      showRotateOauthConfirm,
      sendingTestWebhook,
      sendTestDisabledReason,
    },
    actions: {
      refreshDetail,
      handleIngressChanged,
      setAuthMode,
      setDestinationSessionKey: handleSelectDestinationSession,
      setShowDeleteConfirm,
      setDeleteTransformDir,
      setShowRotateOauthConfirm,
      handleSaveDestination,
      handleDeleteConfirmed,
      handleRotateOauthCallback,
      handleSendTestWebhook,
    },
  };
};
