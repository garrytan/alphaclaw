const { noteStep } = require("../main-thread-stall");
const fs = require("fs");
const os = require("os");
const path = require("path");
const net = require("net");
const { readRelayConfig } = require("./config");
const {
  kRelayEngineVersion,
  kRelaySidecarName,
  relayPaths,
} = require("./constants");
const { resolveEnginePlatform, engineFileName, ensureEngineBinary } = require("./engine-binary");
const { createEngineClient } = require("./engine-client");
const {
  ensureRelayDir,
  enforcePrivateSqliteModes,
  ensureInternalSecret,
  readInternalSecret,
  readRelaySecrets,
  writeRelaySecrets,
  resolveBoxAgentName,
  provisionRelay,
} = require("./provision");
const { openBridgeStore } = require("./bridge-store");
const { createRelayBridge } = require("./bridge");
const { createRelayConfirmations } = require("./confirmations");
const { createRelayNarration } = require("./narration");
const { createRelayOutbound } = require("./outbound");
const { createRelayMasker, collectRelaySecrets } = require("./mask");
const { createSecretStoreAlerts } = require("./secret-store-alerts");
const { createRelayConversations } = require("./conversations");
const { createRelayBrainArchive } = require("./brain-archive");
const { kRelayGuardPluginId } = require("./guard-entry");
const { judgePluginsList, describeMissing } = require("../required-plugins");
const { kPeerPromptMethod } = require("../../plugin/relay-guard");
const { buildTailscaledSidecarEntry, findOnPath } = require("./tailnet");
const { timingSafeStringEqual } = require("../utils/timing-safe");
const { kGatewayPeerScopes } = require("../chat/gateway-client");
const { RelayError, describeRelayError, toRelayError } = require("./errors");

// The relay service: owns the self-hosted Agent Relay on this box.
//
//   boot -> binary (download + verify, backoff) -> internal secret
//        -> engine sidecar (built-in "relay-engine", supervised, restarted)
//        -> /health -> provisioning (workspace + box agent, secrets.json)
//        -> bridge (relay DMs to the box agent become agent runs)
//
// Each step that fails leaves a coded state (errors.js) on the Relay page
// and retries with backoff, except the two that need a person
// (platform_unsupported, secrets_missing). ALPHACLAW_RELAY=off skips it all.
const kRetryBaseMs = 30 * 1000;
const kRetryMaxMs = 30 * 60 * 1000;
const kHealthWaitMs = 60 * 1000;
const kHealthPollMs = 500;
const kRetentionSweepMs = 6 * 60 * 60 * 1000;
const kExposureCheckMs = 10 * 60 * 1000;
const kGuardCheckTimeoutMs = 10 * 1000;
const kNoRetryCodes = new Set(["platform_unsupported", "secrets_missing", "relay_disabled"]);

// The engine runs with only what it needs: no AlphaClaw secret, no provider
// key, no gateway token. RELAYCAST_INTERNAL_SECRET_FILE is a path; the
// secret itself stays in its 0600 file.
const buildRelayEngineSidecarEntry = ({ config, paths, target = resolveEnginePlatform() }) => ({
  name: kRelaySidecarName,
  command: [
    path.join(paths.binDir, engineFileName(target || "unsupported")),
    "--db",
    paths.engineDb,
    "--port",
    String(config.port),
  ],
  cwd: paths.dir,
  env: {
    HOME: paths.dir,
    RELAYCAST_INTERNAL_SECRET_FILE: paths.internalSecretFile,
    RELAYCAST_PUBLIC_WORKSPACE_CREATE: "false",
    ...(config.retentionDays > 0 ? { RELAYCAST_MESSAGE_TTL_DAYS: String(config.retentionDays) } : {}),
  },
  restart: "always",
  stopTimeoutSeconds: 5,
});

// The engine sidecar exists only where a pinned engine build does: on any
// other platform (native Windows) the relay reports platform_unsupported
// instead of a sidecar entry that cannot start.
// The tailnet route (tailnet.js) adds tailscaled beside it when it is on and
// the binary is on PATH; without the binary the tailnet service reports
// tailnet_binary_missing instead.
const buildRelayBuiltinSidecars = ({ config, paths, target = resolveEnginePlatform(), findBinary = findOnPath }) => {
  if (!config.enabled || !target) return [];
  const entries = [buildRelayEngineSidecarEntry({ config, paths, target })];
  const tailscaled = config.tailnet?.mode !== "off" ? findBinary("tailscaled") : null;
  if (tailscaled) entries.push(buildTailscaledSidecarEntry({ config, relayDir: paths.dir, tailscaled }));
  return entries;
};

const listNonLoopbackAddresses = (interfaces = os.networkInterfaces()) => {
  const out = [];
  for (const list of Object.values(interfaces || {})) {
    for (const address of list || []) {
      if (!address || address.internal || !address.address) continue;
      if (address.family === "IPv4" || address.family === 4) {
        out.push(address.address);
      } else if (address.family === "IPv6" || address.family === 6) {
        const lower = String(address.address).toLowerCase();
        // Skip IPv6 link-local (fe80::/10) which requires a zone index to dial.
        if (!/^fe[89ab][0-9a-f]:/.test(lower)) out.push(address.address);
      }
    }
  }
  return out;
};

const probeTcp = (host, port, timeoutMs = 1000) =>
  new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });

const createRelayService = ({
  env = process.env,
  rootDir,
  fsModule = fs,
  getSupervisor,
  readDefaultAgentLabel = () => "",
  resolveAgentId = () => "main",
  createGatewayClient = null,
  fetchImpl = globalThis.fetch,
  ensureBinary = ensureEngineBinary,
  listAddresses = listNonLoopbackAddresses,
  probe = probeTcp,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  logger = console,
  onRelayMessage = () => {},
  onReady = () => {},
  notifyOwner = () => {},
  resolveSenderTrust = () => ({ trust: "peer", reason: "delegates_off" }),
  resolveSetupUrl = () => "",
  countRevokesSince = () => 0,
  resolveGrantCreator = () => null,
  // The thread code of a capy-* agent's attested binding, for messages to
  // the owner (display-names.js).
  resolveBindingThread = () => null,
  // The tailnet route's status (tailnet.js), shown beside the relay's.
  getTailnetStatus = () => null,
  getBlockedHookIds = () => [],
  brainArchiveOptions = {},
  // Test seams for narration (windows, now).
  narrationOptions = {},
}) => {
  const config = readRelayConfig({ env, defaultAgentLabel: readDefaultAgentLabel() });
  const paths = relayPaths(rootDir);
  const engine = createEngineClient({ baseUrl: "http://127.0.0.1:" + config.port, fetchImpl });
  const maskText = createRelayMasker({ rootDir, env, fsModule });
  const state = {
    phase: config.enabled ? "idle" : "off",
    error: null,
    attempts: 0,
    retryAt: null,
    retryTimer: null,
    sweepTimer: null,
    exposureTimer: null,
    auth: null,
    store: null,
    bridge: null,
    archive: null,
    confirmations: null,
    narration: null,
    secretStoreAlerts: null,
    gateway: null,
    peerGateway: null,
    exposure: { checkedAt: null, exposedOn: [] },
    startedAt: null,
    readyAt: null,
    stopped: false,
  };

  const log = (line) => logger.log("[relay] " + line);

  const setPhase = (phase, error = null) => {
    state.phase = phase;
    state.error = error ? describeRelayError(error.code, error.message) : null;
  };

  const getAuth = () => {
    if (!state.auth) throw new RelayError("provisioning_pending", "The relay has not finished provisioning.");
    return state.auth;
  };

  const waitForHealth = async () => {
    const deadline = now() + kHealthWaitMs;
    for (;;) {
      try {
        await engine.health();
        return;
      } catch (error) {
        if (now() >= deadline || state.stopped) throw error;
      }
      await new Promise((resolve) => setTimer(resolve, kHealthPollMs));
    }
  };

  const checkExposure = async () => {
    const exposedOn = [];
    for (const host of listAddresses()) {
      if (await probe(host, config.port)) exposedOn.push(host);
    }
    state.exposure = { checkedAt: new Date(now()).toISOString(), exposedOn };
    if (exposedOn.length) {
      logger.warn("[relay] the relay engine answers on a non-loopback address (" + exposedOn.join(", ") + ") port " + config.port + " (pinned relaycast-engine has no --host loopback bind flag); keep port " + config.port + " firewalled from untrusted networks; every route but /health needs a key, and anonymous workspace creation is off");
    }
  };

  const sweepRetention = () => {
    noteStep("relay retention sweep");
    enforcePrivateSqliteModes(paths.engineDb, fsModule);
    enforcePrivateSqliteModes(paths.bridgeDb, fsModule);
    try {
      const removed = state.store?.prune(config.retentionDays) || 0;
      if (removed) log("retention removed " + removed + " bridged message record(s) older than " + config.retentionDays + " days");
    } catch (error) {
      logger.warn("[relay] retention sweep failed: " + (error?.message || error));
    }
  };

  const scheduleRetry = (error) => {
    if (state.stopped || kNoRetryCodes.has(error.code)) return;
    const delay = Math.min(kRetryMaxMs, kRetryBaseMs * 2 ** Math.min(state.attempts, 10));
    state.attempts += 1;
    state.retryAt = new Date(now() + delay).toISOString();
    state.retryTimer = setTimer(() => {
      state.retryTimer = null;
      void run();
    }, delay);
    state.retryTimer?.unref?.();
  };

  const startBridge = () => {
    if (state.bridge) return;
    state.store = state.store || openBridgeStore({ dbPath: paths.bridgeDb, now });
    // Reads OpenClaw's secret stores once before the first reply, so a store
    // locked at that moment already has values to mask.
    maskText.unreadableStores();
    let bridge = null;
    // Two gateway sockets (GST-2090). The admin socket carries delegate
    // turns and everything that is not a turn (abort, history, sessions,
    // plugins.list, the brain archive), and is the only one whose events and
    // disconnects reach the bridge: OpenClaw broadcasts a run's chat and
    // agent events to every operator client allowed to see the session, and
    // an admin client sees every session, so the events of a turn sent on
    // the peer socket arrive here too. The peer socket (read and write, no
    // admin) carries peer turns only, so OpenClaw never runs them as the
    // owner; its events are dropped so each one is handled once, and its
    // disconnect loses no events.
    if (typeof createGatewayClient === "function") {
      state.gateway = createGatewayClient({
        onEvent: (payload) => bridge?.handleGatewayEvent(payload),
        onDisconnect: () => bridge?.onGatewayDisconnect(),
      });
      state.peerGateway = createGatewayClient({
        scopes: kGatewayPeerScopes,
        onEvent: () => {},
        onDisconnect: () => {},
      });
    }
    const notConnected = async () => { throw new Error("OpenClaw gateway is not connected"); };
    const requestGateway = state.gateway ? state.gateway.requestGateway : notConnected;
    // A factory that dropped the scopes would hand back an admin socket:
    // peer turns then wait instead of running as the owner.
    const peerScopes = state.peerGateway?.scopes;
    const peerUsable = Array.isArray(peerScopes) && !peerScopes.includes("operator.admin");
    if (state.peerGateway && !peerUsable) {
      logger.warn("[relay] the peer gateway socket does not have its own scopes; peer relay messages cannot run until it does");
    }
    // The running gateway's own answer that the relay guard keeps the owner's
    // USER.md and MEMORY.md out of a peer's prompt (GST-7293). openclaw.json
    // cannot tell: OpenClaw skips the hook while hooks.internal.enabled is
    // false, never registers it when the gateway started that way, and lists
    // the guard as active in both cases; its other prompt hook has settings
    // of its own (GST-7294). A gateway that still runs an older guard does not
    // know the method, or answers without ownerTextWithheld. In each case the
    // peer's turn waits.
    let peerPromptHeld = false;
    const checkPeerPrompt = async () => {
      let answer = null;
      try {
        answer = await requestGateway(kPeerPromptMethod, {}, kGuardCheckTimeoutMs);
      } catch (error) {
        if (error?.gatewayResponded !== true) throw error;
      }
      if (answer?.ownerTextWithheld === true) {
        peerPromptHeld = false;
        return;
      }
      if (!peerPromptHeld) logger.warn("[relay] peer relay messages wait, for up to 30 minutes each: the running gateway does not keep the owner's USER.md, MEMORY.md, standing intents and recalled memory out of their prompts. In openclaw.json, set hooks.internal.enabled to true, and under plugins.entries.relay-guard.hooks set allowConversationAccess to true and remove allowPromptModification. Then restart the gateway.");
      peerPromptHeld = true;
      throw new Error("the relay guard cannot keep the owner's files out of the prompt");
    };
    const checkGuard = async () => {
      const body = await requestGateway("plugins.list", {}, kGuardCheckTimeoutMs);
      const judged = judgePluginsList({
        body,
        blockedHookIds: getBlockedHookIds(),
        list: { ids: [kRelayGuardPluginId], malformed: [] },
      });
      if (judged.verdict !== "active" && judged.missing.length > 0) {
        logger.warn("[relay] relay-guard unhealthy: " + describeMissing(judged.missing));
      }
      return judged.verdict === "active";
    };
    state.checkGuard = checkGuard;
    bridge = createRelayBridge({
      engine,
      getAuth,
      store: state.store,
      requestGateway,
      requestPeerGateway: peerUsable ? state.peerGateway.requestGateway : notConnected,
      checkPeerPrompt,
      checkGuard,
      notifyOwner,
      resolveSenderTrust,
      resolveAgentId,
      config,
      onRelayMessage,
      maskText,
      now,
      setTimer,
      clearTimer,
      logger,
    });
    state.bridge = bridge;
    bridge.start();
    // Owner confirmations for a delegate's high-risk calls (GST-2090): the
    // guards write the request, this sends the owner the link and tells the
    // sender the answer, in reply to the message that asked.
    state.confirmations = createRelayConfirmations({
      getStore: () => state.store,
      resolveThread: resolveBindingThread,
      notify: notifyOwner,
      resolveSetupUrl,
      sendToAgent: async (row, text, data) => {
        const message = state.store?.get(row.messageId);
        const { agentToken } = getAuth();
        await engine.reply(agentToken, message?.threadRoot || row.messageId, text, {
          relay_in_reply_to: row.messageId,
          relay_hop: (message?.hop || 0) + 1,
          ...(row.lane ? { relay_lane: row.lane } : {}),
          ...data,
        });
      },
      readRevokes: countRevokesSince,
      resolveGrantCreator,
      now,
      setTimer,
      clearTimer,
      logger,
    });
    state.confirmations.start();
    // Narration of remote agents' asks to the owner (GST-2304) on its own
    // timer, so a failure in it never holds up a confirmation link.
    state.narration = createRelayNarration({
      getStore: () => state.store,
      notify: notifyOwner,
      resolveThread: resolveBindingThread,
      agentLabel: readDefaultAgentLabel,
      env,
      now,
      setTimer,
      clearTimer,
      logger,
      ...narrationOptions,
    });
    state.narration.start();
    // The brain archive reads the engine, the bridge's store and the relay
    // sessions on its own timer; nothing in the bridge waits on it.
    state.archive = createRelayBrainArchive({
      config,
      paths,
      engine,
      getAuth,
      conversations: createRelayConversations({ relayService: { getAuth, engine, getStore: () => state.store }, resolveAgentId }),
      getBridgeStore: () => state.store,
      requestGateway: state.gateway ? state.gateway.requestGateway : null,
      resolveAgentId,
      maskText,
      collectSecrets: () => Array.from(collectRelaySecrets({ rootDir, env, fsModule })),
      env,
      now,
      setTimer,
      clearTimer,
      logger,
      ...brainArchiveOptions,
    });
    state.archive.start();
    state.secretStoreAlerts = createSecretStoreAlerts({
      getStore: () => state.store,
      unreadableStores: maskText.unreadableStores,
      notify: notifyOwner,
      isArchiveWaiting: () => state.archive?.getStatus().phase === "ready",
      resolveSetupUrl,
      now,
      setTimer,
      clearTimer,
      logger,
    });
    state.secretStoreAlerts.start();
    sweepRetention();
    state.sweepTimer = setInterval(sweepRetention, kRetentionSweepMs);
    state.sweepTimer.unref?.();
  };

  const run = async () => {
    if (state.stopped) return;
    try {
      setPhase("downloading");
      ensureRelayDir(paths, fsModule);
      enforcePrivateSqliteModes(paths.engineDb, fsModule);
      const engineDbExistedAtStart = fsModule.existsSync(paths.engineDb);
      await ensureBinary({ binDir: paths.binDir, fetchImpl, fsModule, logger });
      if (state.stopped) return;
      ensureInternalSecret(paths, fsModule);
      if (!engineDbExistedAtStart && !readRelaySecrets(paths, fsModule)) {
        writeRelaySecrets(paths, { state: "creating", startedAt: new Date(now()).toISOString() }, fsModule);
      }
      setPhase("engine_starting");
      const supervisor = getSupervisor();
      if (!supervisor) throw new RelayError("engine_unavailable", "The relay engine sidecar is not registered.");
      supervisor.start();
      try {
        await waitForHealth();
      } catch (error) {
        throw new RelayError("engine_unavailable", "The relay engine did not answer /health within " + kHealthWaitMs / 1000 + " s.");
      }
      enforcePrivateSqliteModes(paths.engineDb, fsModule);
      setPhase("provisioning");
      const agentName = resolveBoxAgentName({ secrets: readRelaySecrets(paths, fsModule), config });
      try {
        state.auth = await provisionRelay({
          client: engine,
          paths,
          agentName,
          agentPersona: "This box's OpenClaw agent (AlphaClaw).",
          engineDbExistedAtStart,
          fsModule,
          logger,
        });
      } catch (error) {
        throw error?.code === "secrets_missing" || error?.code === "provisioning_failed"
          ? error
          : new RelayError("provisioning_failed", "Provisioning failed: " + (error?.message || error));
      }
      if (state.stopped) return;
      enforcePrivateSqliteModes(paths.engineDb, fsModule);
      startBridge();
      await checkExposure().catch(() => {});
      if (!state.exposureTimer) {
        state.exposureTimer = setInterval(() => void checkExposure().catch(() => {}), kExposureCheckMs);
        state.exposureTimer.unref?.();
      }
      state.attempts = 0;
      state.retryAt = null;
      state.readyAt = new Date(now()).toISOString();
      setPhase("ready");
      try {
        onReady();
      } catch {}
      log("ready: engine " + kRelayEngineVersion + " on 127.0.0.1:" + config.port + ", box agent " + state.auth.agentName);
    } catch (error) {
      const relayError = toRelayError(error);
      setPhase("failed", relayError);
      logger.warn("[relay] " + relayError.code + ": " + relayError.message);
      scheduleRetry(relayError);
    }
  };

  const start = () => {
    if (!config.enabled) {
      log("off (ALPHACLAW_RELAY=off)");
      return;
    }
    if (state.startedAt) return;
    state.startedAt = new Date(now()).toISOString();
    void run();
  };

  const stop = () => {
    state.stopped = true;
    if (state.retryTimer) clearTimer(state.retryTimer);
    if (state.sweepTimer) clearInterval(state.sweepTimer);
    if (state.exposureTimer) clearInterval(state.exposureTimer);
    state.bridge?.stop();
    state.confirmations?.stop();
    state.confirmations = null;
    state.narration?.stop();
    state.narration = null;
    state.secretStoreAlerts?.stop();
    state.secretStoreAlerts = null;
    const archiveStopped = state.archive?.stop();
    state.archive = null;
    try {
      state.gateway?.close();
    } catch {}
    try {
      state.peerGateway?.close();
    } catch {}
    try {
      state.store?.close();
    } catch {}
    state.store = null;
    state.bridge = null;
    return archiveStopped;
  };

  const getStatus = () => {
    const supervisor = config.enabled ? getSupervisor?.() : null;
    const engineProcess = supervisor?.getStatus?.() || null;
    return {
      enabled: config.enabled,
      phase: state.phase,
      error: state.error,
      retryAt: state.retryAt,
      engine: {
        version: kRelayEngineVersion,
        target: resolveEnginePlatform(),
        port: config.port,
        process: engineProcess
          ? {
              status: engineProcess.status || null,
              pid: engineProcess.pid || null,
              starts: engineProcess.starts ?? null,
              startedAt: engineProcess.startedAt || null,
              lastExit: engineProcess.lastExit || null,
              crashLoop: engineProcess.crashLoop || null,
            }
          : null,
        exposure: state.exposure,
      },
      agentName: state.auth?.agentName || null,
      settings: {
        retentionDays: config.retentionDays,
        maxConcurrent: config.maxConcurrent,
        hourlyCap: config.hourlyCap,
        agentNameRejected: config.agentNameRejected,
        delegateAgents: [...config.delegateAgents],
        delegateAgentsRejected: config.delegateAgentsRejected,
        delegateToolsRejected: config.delegateToolsRejected,
        trustedBindingsRejected: config.trustedBindingsRejected,
      },
      tailnet: getTailnetStatus(),
      bridge: state.bridge ? state.bridge.getStatus() : null,
      narration: state.narration ? state.narration.getStatus() : null,
      archive: state.archive ? state.archive.getStatus() : { enabled: config.enabled && config.brainMode !== "off", phase: config.enabled && config.brainMode !== "off" ? "waiting" : "off", code: null },
      masking: config.enabled ? { unreadableStores: maskText.unreadableStores() } : null,
      startedAt: state.startedAt,
      readyAt: state.readyAt,
    };
  };

  const fileSize = (file) => {
    try {
      return fsModule.statSync(file).size;
    } catch {
      return null;
    }
  };

  const outbound = createRelayOutbound({
    relayDir: paths.dir,
    getStore: () => state.store,
    getBoxAgentName: () => {
      try {
        return getAuth().agentName || null;
      } catch {
        return null;
      }
    },
    resolveRecipientTrust: (recipient) => {
      try {
        return resolveSenderTrust(recipient) || { trust: "peer" };
      } catch {
        return { trust: "peer" };
      }
    },
    maskText,
    fsModule,
  });

  return {
    config,
    paths,
    engine,
    start,
    stop,
    getStatus,
    getAuth,
    maskText,
    // The bearer of /relay/internal/mask: the relay's internal secret (0600).
    isInternalSecret: (candidate) => {
      if (!config.enabled || !candidate) return false;
      try {
        return timingSafeStringEqual(String(candidate), readInternalSecret(paths, fsModule));
      } catch {
        return false;
      }
    },
    getStore: () => state.store,
    // Long messages both ways and the owner-provenance statement (outbound.js).
    outbound,
    // The owner's side of a confirmation (routes/relay-confirm.js).
    confirmations: {
      resolveToken: (token) => state.confirmations?.resolveToken(token) || null,
      mayAnswer: (row, identity) => Boolean(state.confirmations?.mayAnswer(row, identity)),
      describeSender: (sender) => state.confirmations?.describeSender(sender) || { id: String(sender), title: null },
      decide: async (args) => (state.confirmations ? state.confirmations.decide(args) : { ok: false }),
    },
    retryArchive: () => (state.archive ? state.archive.retry() : null),
    demoteSender: (sender, reason) => (state.bridge ? state.bridge.demoteSender(sender, reason) : 0),
    resolveAgentId,
    isReady: () => state.phase === "ready",
    dbSizes: () => ({ engine: fileSize(paths.engineDb), bridge: fileSize(paths.bridgeDb), archive: fileSize(paths.archiveDb) }),
    _internal: { run, checkExposure, sweepRetention, state },
  };
};

module.exports = { createRelayService, buildRelayEngineSidecarEntry, buildRelayBuiltinSidecars, listNonLoopbackAddresses };
