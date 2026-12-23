const { diagnoseGroupGuard } = require("./telegram-group-guard-entry");
const {
  kRuntimeStateMethod,
  kTelegramGroupNoopReloadPrefixes,
  hashTelegramGroupRule,
} = require("../plugin/group-guard");
const { redactSecretText } = require("./utils/redact");

const kActivationStates = Object.freeze(["saved", "pending_activation", "verified_active", "failed"]);
const kDefaultActivationWaitMs = 2500;
const kDefaultActivationPollMs = 250;
const kDefaultStallAfterMs = 20_000;
const kDefaultRpcTimeoutMs = 2500;
const kDownstreamPolicyNote =
  "OpenClaw Telegram group routing is verified active; any separate host access-control policy or other installed plugins remain independent and enforce their own fail-closed rules.";

const kNextStartNote =
  "The saved rule is not confirmed active; it takes effect the next time the gateway starts.";

const isPlainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

const cleanText = (value, maxLen = 220) => {
  const safe = redactSecretText(String(value ?? "")).replace(/\s+/g, " ").trim();
  return safe.length > maxLen ? safe.slice(0, maxLen - 1) + "…" : safe;
};

const isUnknownMethodError = (error) => {
  const message = String(error?.message || error || "");
  const code = String(error?.code || error?.gatewayCode || "");
  return (
    /unknown method|method not found|not implemented/i.test(message) ||
    (code === "INVALID_REQUEST" && /method/i.test(message)) ||
    code === "METHOD_NOT_FOUND"
  );
};

const extractReloadSignals = ({ channelsStatus, health, accountId = null }) => {
  let reloadDeferred = false;
  let channelPaused = false;
  let deferralMessage = null;
  const wantedAccountId = typeof accountId === "string" && accountId.trim() ? accountId.trim() : null;

  const inspectText = (text) => {
    const clean = cleanText(text, 240);
    if (!clean) return;
    const lower = clean.toLowerCase();
    if (lower.includes("paused for reload")) {
      channelPaused = true;
      reloadDeferred = true;
      if (!deferralMessage) deferralMessage = clean;
    } else if (
      lower.includes("deferred while active work finishes") ||
      lower.includes("reload deferred") ||
      lower.includes("reload is deferred")
    ) {
      reloadDeferred = true;
      if (!deferralMessage) deferralMessage = clean;
    }
  };

  if (isPlainObject(channelsStatus)) {
    for (const issue of Array.isArray(channelsStatus.statusIssues) ? channelsStatus.statusIssues : []) {
      const issueChannel = typeof issue?.channel === "string" ? issue.channel.trim().toLowerCase() : "";
      if (issueChannel && issueChannel !== "telegram") continue;
      inspectText(issue?.message || issue);
    }
    const accounts = Array.isArray(channelsStatus.channelAccounts?.telegram)
      ? channelsStatus.channelAccounts.telegram
      : [];
    for (const account of accounts) {
      const acctId = typeof account?.accountId === "string" ? account.accountId.trim() : "";
      if (wantedAccountId && acctId && acctId !== wantedAccountId) continue;
      for (const issue of Array.isArray(account?.statusIssues) ? account.statusIssues : []) {
        inspectText(issue?.message || issue);
      }
      if (account?.lastError) inspectText(account.lastError);
    }
    const telegramChannel = channelsStatus.channels?.telegram;
    if (telegramChannel?.lastError) inspectText(telegramChannel.lastError);
    for (const warning of Array.isArray(channelsStatus.warnings) ? channelsStatus.warnings : []) {
      if (typeof warning === "string" && warning.toLowerCase().includes("telegram")) inspectText(warning);
    }
  }

  const hotReloadStatus =
    typeof health?.configReload?.hotReloadStatus === "string"
      ? health.configReload.hotReloadStatus.trim().toLowerCase()
      : null;

  return { reloadDeferred, channelPaused, deferralMessage, hotReloadStatus };
};

const hasNoopGroupPrefixes = (prefixes) => {
  if (!Array.isArray(prefixes)) return false;
  return kTelegramGroupNoopReloadPrefixes.every((prefix) => prefixes.includes(prefix));
};

const describeMissingGuardDetail = (guardDiag) => {
  switch (guardDiag?.detailCode) {
    case "allowlist_missing":
      return {
        detail:
          'Saved to openclaw.json, but "group-guard" is not listed in plugins.allow. Without group-guard loaded, AlphaClaw cannot verify live activation or avoid Telegram reload deferrals under active load.',
        action:
          'Add "group-guard" to plugins.allow in openclaw.json (or let AlphaClaw configure it on the next gateway start) so live verification and instant activation take effect.',
      };
    case "denied":
      return {
        detail:
          'Saved to openclaw.json, but "group-guard" is blocked in plugins.deny. AlphaClaw cannot verify live activation or prevent active-load reload deferrals while it is denied.',
        action: 'Remove "group-guard" from plugins.deny and restart the gateway when safe.',
      };
    case "plugins_disabled":
      return {
        detail:
          "Saved to openclaw.json, but plugins.enabled is false so AlphaClaw's group-guard plugin cannot run.",
        action: "Enable plugins in openclaw.json and restart the gateway when safe.",
      };
    case "entry_disabled":
    case "conversation_access_disabled":
    case "load_path_missing":
      return {
        detail:
          "Saved to openclaw.json, but AlphaClaw's group-guard plugin entry is disabled or incomplete in openclaw.json.",
        action: "Re-enable plugins.entries.group-guard (with hooks.allowConversationAccess: true) and restart the gateway when safe.",
      };
    case "foreign":
      return {
        detail:
          "Saved to openclaw.json, but plugins.entries.group-guard is managed outside AlphaClaw and does not expose AlphaClaw's live Telegram group activation probe.",
        action: "Review the custom group-guard plugin or restore AlphaClaw's managed group-guard entry.",
      };
    case "missing":
      return {
        detail:
          "Saved to openclaw.json, but AlphaClaw's group-guard plugin entry is not in openclaw.json yet (it is added on gateway start).",
        action: "The change stays pending until OpenClaw finishes reloading Telegram; restart the gateway when safe to enable instant activation and live verification.",
      };
    default:
      return {
        detail:
          "Saved to openclaw.json, but the running OpenClaw gateway has not loaded the updated AlphaClaw group-guard plugin yet.",
        action:
          "Activation under active load may wait for active runs to finish until the gateway next restarts with the updated group-guard plugin.",
      };
  }
};

const probeGatewayTelegramActivation = async ({
  readGatewayRpc,
  accountId = "default",
  cfg = {},
  rpcTimeoutMs = kDefaultRpcTimeoutMs,
  now = () => Date.now(),
} = {}) => {
  const checkedAt = new Date(now()).toISOString();
  const reloadMode = String(cfg?.gateway?.reload?.mode ?? "hybrid").trim().toLowerCase() || "hybrid";
  const guardDiag = diagnoseGroupGuard(cfg);

  if (typeof readGatewayRpc !== "function") {
    return {
      probed: false,
      gatewayReachable: false,
      groupGuardLoaded: false,
      noopHotActivation: false,
      reloadMode,
      hotReloadStatus: reloadMode === "off" ? "disabled" : null,
      reloadDeferred: false,
      channelPaused: false,
      deferralMessage: null,
      runtimeAccountPolicy: null,
      runtimeGroups: null,
      guardDiag,
      checkedAt,
      error: null,
    };
  }

  const [stateRes, channelsRes, healthRes] = await Promise.allSettled([
    readGatewayRpc(kRuntimeStateMethod, { accountId }, { timeoutMs: rpcTimeoutMs }),
    readGatewayRpc("channels.status", { channel: "telegram", probe: false }, { timeoutMs: rpcTimeoutMs }),
    readGatewayRpc("health", { probe: false }, { timeoutMs: rpcTimeoutMs }),
  ]);

  const channelsOk = channelsRes.status === "fulfilled";
  const healthOk = healthRes.status === "fulfilled";
  const stateOk = stateRes.status === "fulfilled" && isPlainObject(stateRes.value);
  const stateMissingMethod =
    stateRes.status === "rejected" && isUnknownMethodError(stateRes.reason);

  const gatewayReachable = stateOk || channelsOk || healthOk || stateMissingMethod;
  const { reloadDeferred, channelPaused, deferralMessage, hotReloadStatus } = extractReloadSignals({
    channelsStatus: channelsOk ? channelsRes.value : null,
    health: healthOk ? healthRes.value : null,
    accountId,
  });

  if (!gatewayReachable) {
    const firstErr =
      stateRes.status === "rejected"
        ? stateRes.reason
        : channelsRes.status === "rejected"
          ? channelsRes.reason
          : healthRes.status === "rejected"
            ? healthRes.reason
            : new Error("Gateway did not answer");
    return {
      probed: true,
      gatewayReachable: false,
      groupGuardLoaded: false,
      noopHotActivation: false,
      reloadMode,
      hotReloadStatus,
      reloadDeferred: false,
      channelPaused: false,
      deferralMessage: null,
      runtimeAccountPolicy: null,
      runtimeGroups: null,
      guardDiag,
      checkedAt,
      error: cleanText(firstErr?.message || firstErr || "Gateway unreachable"),
    };
  }

  const runtimeState = stateOk ? stateRes.value : null;
  const groupGuardLoaded = Boolean(runtimeState && runtimeState.ok === true && isPlainObject(runtimeState.groups));
  const noopHotActivation = groupGuardLoaded && hasNoopGroupPrefixes(runtimeState.noopReloadPrefixes);
  const effectiveReloadMode =
    typeof runtimeState?.reloadMode === "string" && runtimeState.reloadMode.trim()
      ? runtimeState.reloadMode.trim().toLowerCase()
      : reloadMode;

  return {
    probed: true,
    gatewayReachable: true,
    groupGuardLoaded,
    noopHotActivation,
    reloadMode: effectiveReloadMode,
    hotReloadStatus,
    reloadDeferred,
    channelPaused,
    deferralMessage,
    runtimeAccountPolicy:
      typeof runtimeState?.groupPolicy === "string" ? runtimeState.groupPolicy : null,
    runtimeGroups: groupGuardLoaded ? runtimeState.groups : null,
    runtimeAccessHash: (groupGuardLoaded && runtimeState.accessHash) || null,
    guardDiag,
    checkedAt,
    error: stateRes.status === "rejected" && !stateMissingMethod
      ? cleanText(stateRes.reason?.message || stateRes.reason)
      : null,
  };
};

const evaluateGroupActivation = ({
  group,
  diskEntry,
  accountPolicy,
  probe,
  cfg = {},
  nowMs = Date.now(),
  stallAfterMs = kDefaultStallAfterMs,
} = {}) => {
  if (!group) return null;
  if (!group.inConfig && !group.pendingBlockAt) return null;

  const checkedAt = probe?.checkedAt || new Date(nowMs).toISOString();
  const reloadMode = probe?.reloadMode || String(cfg?.gateway?.reload?.mode ?? "hybrid").trim().toLowerCase() || "hybrid";
  const hotReloadOff = reloadMode === "off" || probe?.hotReloadStatus === "disabled";
  const downstreamNote =
    group.mode === "approved" || group.mode === "trusted" ? kDownstreamPolicyNote : null;

  if (group.pendingBlockAt && !group.blockHeldForAccount) {
    return {
      state: "failed",
      label: "Activation failed",
      reason: "config_save_incomplete",
      summary: "Config save did not finish",
      detail:
        "The block is held by AlphaClaw's group guard, but openclaw.json was not updated yet.",
      action: "Choose Blocked again to finish saving openclaw.json.",
      verified: false,
      checkedAt,
      runtimeMatchesDisk: false,
      reloadDeferred: Boolean(probe?.reloadDeferred),
      groupGuardLoaded: Boolean(probe?.groupGuardLoaded),
      downstreamNote: null,
    };
  }

  const diskHash = diskEntry ? hashTelegramGroupRule(diskEntry) : null;

  if (!probe || !probe.probed) {
    if (hotReloadOff) {
      return {
        state: "failed",
        label: "Activation failed",
        reason: "hot_reload_disabled",
        summary: "OpenClaw hot reload is off",
        detail:
          'Saved to openclaw.json, but gateway.reload.mode is "off", so OpenClaw will not load this change automatically.',
        action: kNextStartNote + ' Set gateway.reload.mode to "hybrid" or restart the OpenClaw gateway.',
        verified: false,
        checkedAt,
        runtimeMatchesDisk: false,
        reloadDeferred: false,
        groupGuardLoaded: false,
        downstreamNote: null,
      };
    }
    return {
      state: "saved",
      label: "Saved",
      reason: "verification_unavailable",
      summary: "Saved to openclaw.json",
      detail:
        "Saved to openclaw.json. Live OpenClaw runtime verification is unavailable from this context.",
      action: "Refresh from a connected gateway session to verify live activation.",
      verified: false,
      checkedAt,
      runtimeMatchesDisk: false,
      reloadDeferred: false,
      groupGuardLoaded: false,
      downstreamNote: null,
    };
  }

  if (!probe.gatewayReachable) {
    return {
      state: "failed",
      label: "Activation failed",
      reason: "gateway_unreachable",
      summary: "OpenClaw gateway unreachable",
      detail:
        "Saved to openclaw.json, but AlphaClaw could not reach the OpenClaw gateway to verify activation" +
        (probe.error ? ": " + probe.error + "." : "."),
      action: kNextStartNote + " Check that the OpenClaw gateway is running and healthy, then refresh.",
      verified: false,
      checkedAt,
      runtimeMatchesDisk: false,
      reloadDeferred: false,
      groupGuardLoaded: false,
      downstreamNote: null,
    };
  }

  if (probe.groupGuardLoaded && isPlainObject(probe.runtimeGroups)) {
    const runtimeEntry = probe.runtimeGroups[group.groupId] || null;
    const runtimeMatchesDisk = Boolean(diskHash && runtimeEntry && runtimeEntry.hash === diskHash);
    const normalizePolicy = (value) => {
      if (typeof value !== "string") return null;
      const trimmed = value.trim().toLowerCase();
      return trimmed || null;
    };
    const diskPolicy = normalizePolicy(accountPolicy);
    const runtimePolicy = normalizePolicy(probe.runtimeAccountPolicy);
    const policyMatches =
      runtimePolicy === diskPolicy || (diskPolicy === null && runtimePolicy === "allowlist");

    if (runtimeMatchesDisk && policyMatches && !probe.channelPaused) {
      return {
        state: "verified_active",
        label: "Verified active",
        reason: null,
        summary: "Active in OpenClaw",
        detail:
          "Verified against the running OpenClaw gateway's live Telegram group routing config.",
        action: null,
        verified: true,
        checkedAt,
        runtimeMatchesDisk: true,
        reloadDeferred: Boolean(probe.reloadDeferred),
        groupGuardLoaded: true,
        downstreamNote,
      };
    }

    if (probe.channelPaused) {
      return {
        state: "pending_activation",
        label: "Pending activation",
        reason: "channel_paused_for_reload",
        summary: "Telegram channel paused for reload",
        detail:
          probe.deferralMessage ||
          "Saved to openclaw.json, but OpenClaw's Telegram channel runtime is paused for reload.",
        action: "Wait for Telegram reload to finish; this status updates automatically.",
        verified: false,
        checkedAt,
        runtimeMatchesDisk,
        reloadDeferred: true,
        groupGuardLoaded: true,
        downstreamNote: null,
      };
    }

    if (hotReloadOff) {
      return {
        state: "failed",
        label: "Activation failed",
        reason: "hot_reload_disabled",
        summary: "OpenClaw hot reload is off",
        detail:
          'Saved to openclaw.json, but OpenClaw hot reload is disabled ("off"), so the running gateway still holds the previous rule.',
        action: kNextStartNote + ' Set gateway.reload.mode to "hybrid" or restart the OpenClaw gateway.',
        verified: false,
        checkedAt,
        runtimeMatchesDisk: false,
        reloadDeferred: Boolean(probe.reloadDeferred),
        groupGuardLoaded: true,
        downstreamNote: null,
      };
    }

    if (probe.reloadDeferred) {
      return {
        state: "pending_activation",
        label: "Pending activation",
        reason: "reload_deferred",
        summary: "Waiting for active work to finish",
        detail:
          "Saved to openclaw.json, but OpenClaw deferred the Telegram channel reload while active work finishes" +
          (probe.deferralMessage ? " (" + probe.deferralMessage + ")." : "."),
        action: "Wait for active Telegram runs to complete; messages may be dropped until reload commits.",
        verified: false,
        checkedAt,
        runtimeMatchesDisk: false,
        reloadDeferred: true,
        groupGuardLoaded: true,
        downstreamNote: null,
      };
    }

    const updatedMs = group.updatedAt ? Date.parse(group.updatedAt) : NaN;
    const withinGrace = Number.isFinite(updatedMs) && nowMs - updatedMs < stallAfterMs;
    if (withinGrace) {
      return {
        state: "pending_activation",
        label: "Pending activation",
        reason: "reload_in_progress",
        summary: "Waiting for OpenClaw reload",
        detail:
          "Saved to openclaw.json; waiting for OpenClaw to commit the updated Telegram group rule into live memory.",
        action: "This status refreshes automatically once OpenClaw loads the change.",
        verified: false,
        checkedAt,
        runtimeMatchesDisk: false,
        reloadDeferred: false,
        groupGuardLoaded: true,
        downstreamNote: null,
      };
    }

    if (!policyMatches) {
      return {
        state: "failed",
        label: "Activation failed",
        reason: "account_policy_mismatch",
        summary: "Live Telegram groupPolicy differs from disk",
        detail:
          "Saved to openclaw.json (groupPolicy=" +
          (diskPolicy || "(unset)") +
          "), but the running gateway still reports groupPolicy=" +
          (runtimePolicy || "(unset)") +
          ".",
        action: "Check OpenClaw gateway logs for config reload errors, then refresh or restart when safe.",
        verified: false,
        checkedAt,
        runtimeMatchesDisk: false,
        reloadDeferred: false,
        groupGuardLoaded: true,
        downstreamNote: null,
      };
    }

    return {
      state: "failed",
      label: "Activation failed",
      reason: "runtime_mismatch_stalled",
      summary: "Live gateway still holds an older rule",
      detail:
        "Saved to openclaw.json, but OpenClaw's live runtime has not loaded this group's rule. Messages may be dropped until the config reload succeeds.",
      action: "Check OpenClaw gateway logs for config validation or reload errors, then refresh.",
      verified: false,
      checkedAt,
      runtimeMatchesDisk: false,
      reloadDeferred: false,
      groupGuardLoaded: true,
      downstreamNote: null,
    };
  }

  if (hotReloadOff) {
    return {
      state: "failed",
      label: "Activation failed",
      reason: "hot_reload_disabled",
      summary: "OpenClaw hot reload is off",
      detail:
        'Saved to openclaw.json, but OpenClaw hot reload is disabled ("off") and live verification is unavailable.',
      action: kNextStartNote + ' Set gateway.reload.mode to "hybrid" or restart the OpenClaw gateway.',
      verified: false,
      checkedAt,
      runtimeMatchesDisk: false,
      reloadDeferred: Boolean(probe.reloadDeferred),
      groupGuardLoaded: false,
      downstreamNote: null,
    };
  }

  const missingCopy = describeMissingGuardDetail(probe.guardDiag);
  const deferredSuffix = probe.reloadDeferred
    ? " OpenClaw also reports Telegram reload is deferred while active work finishes" +
      (probe.deferralMessage ? " (" + probe.deferralMessage + ")." : ".")
    : "";

  return {
    state: "pending_activation",
    label: "Pending activation",
    reason: probe.reloadDeferred ? "reload_deferred" : "group_guard_not_loaded",
    summary: probe.reloadDeferred
      ? "Waiting for active work to finish"
      : "Waiting for live verification (group-guard not loaded)",
    detail: missingCopy.detail + deferredSuffix,
    action: missingCopy.action,
    verified: false,
    checkedAt,
    runtimeMatchesDisk: false,
    reloadDeferred: Boolean(probe.reloadDeferred),
    groupGuardLoaded: false,
    downstreamNote: null,
  };
};

const describeActivationCheckFailure = ({ detail, checkedAt }) => ({
  state: "failed",
  label: "Activation failed",
  reason: "activation_check_failed",
  summary: "Could not check OpenClaw",
  detail: "Saved to openclaw.json, but AlphaClaw could not check whether OpenClaw loaded it: " + cleanText(detail) + ".",
  action: kNextStartNote + " Refresh to check again.",
  verified: false,
  checkedAt,
  runtimeMatchesDisk: false,
  reloadDeferred: false,
  groupGuardLoaded: false,
  downstreamNote: null,
});

const summarizeRuntimeActivation = ({ probe, groups = [] } = {}) => {
  const counts = { verified_active: 0, pending_activation: 0, saved: 0, failed: 0 };
  for (const group of groups) {
    const state = group?.activation?.state;
    if (state && Object.hasOwn(counts, state)) counts[state] += 1;
  }

  let issue = null;
  if (probe?.probed) {
    if (!probe.gatewayReachable) {
      issue = {
        state: "failed",
        reason: "gateway_unreachable",
        title: "Cannot verify live group activation",
        detail:
          "AlphaClaw could not reach the OpenClaw gateway" +
          (probe.error ? ": " + probe.error + "." : "."),
        action: "Check that the OpenClaw gateway is running, then refresh.",
      };
    } else if (probe.reloadMode === "off" || probe.hotReloadStatus === "disabled") {
      issue = {
        state: "failed",
        reason: "hot_reload_disabled",
        title: "OpenClaw hot reload is disabled",
        detail:
          'gateway.reload.mode is "off", so Telegram group changes saved on disk will not take effect until the gateway restarts.',
        action: 'Set gateway.reload.mode to "hybrid" or restart the OpenClaw gateway.',
      };
    } else if (probe.reloadDeferred || probe.channelPaused) {
      issue = {
        state: "pending_activation",
        reason: probe.channelPaused ? "channel_paused_for_reload" : "reload_deferred",
        title: probe.channelPaused
          ? "Telegram channel paused for reload"
          : "Telegram channel reload deferred while active work finishes",
        detail:
          probe.deferralMessage ||
          "OpenClaw deferred reloading Telegram while active runs finish. Newly approved groups stay pending until reload completes.",
        action: "Wait for active Telegram runs to complete; this page refreshes automatically.",
      };
    } else if (!probe.groupGuardLoaded) {
      const missingCopy = describeMissingGuardDetail(probe.guardDiag);
      issue = {
        state: "pending_activation",
        reason: "group_guard_not_loaded",
        title: "Live activation verification unavailable until group-guard loads",
        detail: missingCopy.detail,
        action: missingCopy.action,
      };
    }
  }

  return {
    probed: Boolean(probe?.probed),
    gatewayReachable: Boolean(probe?.gatewayReachable),
    groupGuardLoaded: Boolean(probe?.groupGuardLoaded),
    noopHotActivation: Boolean(probe?.noopHotActivation),
    hotReloadEnabled: probe ? probe.reloadMode !== "off" && probe.hotReloadStatus !== "disabled" : true,
    reloadMode: probe?.reloadMode || "hybrid",
    reloadDeferred: Boolean(probe?.reloadDeferred),
    channelPaused: Boolean(probe?.channelPaused),
    deferralMessage: probe?.deferralMessage || null,
    checkedAt: probe?.checkedAt || new Date().toISOString(),
    counts,
    issue,
  };
};

const waitForGroupActivation = async ({
  readGatewayRpc,
  accountId = "default",
  group,
  diskEntry,
  accountPolicy,
  cfg = {},
  waitMs = kDefaultActivationWaitMs,
  pollMs = kDefaultActivationPollMs,
  rpcTimeoutMs = kDefaultRpcTimeoutMs,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => Date.now(),
} = {}) => {
  const deadline = now() + Math.max(0, Number(waitMs) || 0);
  let lastProbe = null;
  let lastActivation = null;

  for (let attempt = 0; attempt < 40; attempt += 1) {
    lastProbe = await probeGatewayTelegramActivation({
      readGatewayRpc,
      accountId,
      cfg,
      rpcTimeoutMs,
      now,
    });
    lastActivation = evaluateGroupActivation({
      group,
      diskEntry,
      accountPolicy,
      probe: lastProbe,
      cfg,
      nowMs: now(),
    });
    if (!lastActivation) return { probe: lastProbe, activation: null };
    if (lastActivation.state === "verified_active") return { probe: lastProbe, activation: lastActivation };
    if (lastActivation.state !== "pending_activation" || lastActivation.reason !== "reload_in_progress") {
      return { probe: lastProbe, activation: lastActivation };
    }
    const remaining = deadline - now();
    if (remaining <= 0) return { probe: lastProbe, activation: lastActivation };
    await sleep(Math.min(pollMs, remaining));
  }

  return { probe: lastProbe, activation: lastActivation };
};

module.exports = {
  kNextStartNote,
  describeActivationCheckFailure,
  kActivationStates,
  kDefaultActivationWaitMs,
  kDefaultActivationPollMs,
  kDefaultStallAfterMs,
  kDownstreamPolicyNote,
  probeGatewayTelegramActivation,
  evaluateGroupActivation,
  summarizeRuntimeActivation,
  waitForGroupActivation,
};
