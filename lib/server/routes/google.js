const {
  kDefaultGoogleClient,
  kDefaultGoogleScopes,
  createGoogleAccountId,
  readGoogleState,
  readGoogleStateForWrite,
  writeGoogleState,
  updateGoogleState,
  listGoogleAccounts,
  getGoogleAccountById,
  getGoogleAccountByEmailAndClient,
  upsertGoogleAccount,
  removeGoogleAccount,
  setAccountGmailWatch,
  isValidGoogleClientName,
} = require("../google-state");
const { sendIfConfigUnreadable } = require("../utils/config-unreadable");
const { revokeGoogleAccount, retryableDisconnectError } = require("../google-disconnect");
const crypto = require("crypto");
const os = require("os");
const path = require("path");
const { syncBootstrapPromptFiles } = require("../onboarding/workspace");
const { installGogCliSkill } = require("../gog-skill");
const { isReadOnlyOnboarding } = require("../onboarding/state");
const { parseJsonSafe } = require("../utils/json");
const { quoteShellArg } = require("../utils/shell");
const { writeFileAtomic } = require("../utils/safe-file");
const { logRejectedInput } = require("../utils/input-audit");
const { timingSafeStringEqual } = require("../utils/timing-safe");
const {
  jsStringLiteral,
  htmlText,
  openerTargetOrigin,
} = require("./oauth-callback-html");
// Direct require, NOT the injected `constants` param: test harnesses hand-
// build that object and must not silently undefine the OAuth TTL/cap.
const {
  kGoogleOauthStateTtlMs,
  kGoogleOauthMaxPendingFlows,
} = require("../constants");
const { wrapAsync } = require("../utils/wrap-async");
const {
  classifyBrowserOrigin,
  kOriginMismatchBody,
  logOriginRefusal,
  requestBrowserOrigin,
} = require("../origin-guard");
const { isTrustedProxyPeer } = require("../login-client-ip");

const uniqueServiceLabels = (scopes) =>
  Array.from(
    new Set(
      (scopes || [])
        .map((scope) => String(scope || "").split(":")[0])
        .filter(Boolean),
    ),
  );

const registerGoogleRoutes = ({
  app,
  fs,
  isGatewayRunning,
  gogCmd,
  getBaseUrl,
  readGoogleCredentials,
  getApiEnableUrl,
  constants,
  // Best-effort watch teardown on disconnect (injected by register-server-
  // routes after the gmail-watch service is built). Optional: absent in tests
  // and non-gmail deployments, so every call site guards it.
  stopGmailWatch = null,
  runGoogleAccountDisconnect = null,
  // Re-lists gog's own accounts for the prompt; resolves when done and
  // never rejects. Optional: absent in tests.
  refreshGogAccounts = null,
  // The canonical public origin (resolveSetupUrl) for the start route's
  // same-origin check (origin-guard.js).
  getTrustedBrowserOrigin = () => "",
  // The page's Tailscale address, or "" when it opens on the public one.
  tailnetPageUrl = "",
}) => {
  const {
    GOG_CONFIG_DIR,
    GOG_STATE_PATH,
    API_TEST_COMMANDS,
    BASE_SCOPES,
    SCOPE_MAP,
    REVERSE_SCOPE_MAP,
    kMaxGoogleAccounts,
    gogClientCredentialsPath,
  } = constants;

  // Google refresh tokens are staged on disk to hand to `gog auth tokens
  // import/export`. A predictable `/tmp/gog-*-<ms>.json` at default 0644 in
  // the shared, world-writable /tmp is a symlink-hijack + world-readable
  // credential leak (same H14 class the git-askpass helper was moved off of).
  // Mint a private 0700 dir per operation and run the callback with a path
  // inside it; the whole dir is removed afterward.
  const withPrivateTokenFile = async (basename, callback) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-gog-"));
    try {
      return await callback(path.join(dir, basename));
    } finally {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  };

  const readState = () => readGoogleState({ fs, statePath: GOG_STATE_PATH });
  const saveState = (state) => writeGoogleState({ fs, statePath: GOG_STATE_PATH, state });
  // Locked read-modify-write for mutations that race a concurrent OAuth-callback
  // completion (disconnect removal, callback upsert). The mutator receives fresh
  // state read under the lock and returns the next state.
  const updateState = (mutator) =>
    updateGoogleState({ fs, statePath: GOG_STATE_PATH, mutator });
  const syncBootstrapTools = (req) => {
    const sync = () => {
      // Read-only onboarding: never write into the OpenClaw folder.
      if (isReadOnlyOnboarding({ fsModule: fs })) return;
      try {
        syncBootstrapPromptFiles({
          fs,
          workspaceDir: constants.WORKSPACE_DIR,
          baseUrl: tailnetPageUrl || getBaseUrl(req),
        });
      } catch {}
      try {
        installGogCliSkill({ fs, openclawDir: constants.OPENCLAW_DIR });
      } catch {}
    };
    // The state change may have added or removed a gog token too: re-list
    // first, so a just-disconnected account never shows as set up outside.
    if (!refreshGogAccounts) return sync();
    refreshGogAccounts().then(sync, sync);
  };

  // Live probe. `probedClients` records which clients actually answered so a
  // gog outage is distinguishable from "no valid accounts" (fix wave F098).
  const listAuthenticatedAccounts = async (state) => {
    const configuredClients = new Set([kDefaultGoogleClient]);
    listGoogleAccounts(state).forEach((account) => {
      const client = String(account.client || kDefaultGoogleClient).trim() || kDefaultGoogleClient;
      configuredClients.add(client);
    });
    const combined = [];
    const probedClients = new Set();
    for (const client of configuredClients) {
      const command =
        client === kDefaultGoogleClient
          ? "auth list --json --check"
          : `--client ${quoteShellArg(client)} auth list --json --check`;
      const result = await gogCmd(command, { quiet: true });
      if (!result.ok) continue;
      probedClients.add(client);
      const parsed = parseJsonSafe(result.stdout, { accounts: [] });
      const accounts = Array.isArray(parsed?.accounts) ? parsed.accounts : [];
      accounts.forEach((entry) => {
        combined.push({
          ...entry,
          client: String(entry.client || client || kDefaultGoogleClient).trim() || kDefaultGoogleClient,
        });
      });
    }
    combined.probedClients = probedClients;
    return combined;
  };

  // The probe wins over the sticky state flag (F098): a revoked/expired grant
  // shows "Connected" forever otherwise. Only when gog itself did not answer
  // for this account's client does the last known flag stand in.
  const resolveAuthenticated = ({ account, authenticatedAccounts }) => {
    const client = String(account.client || kDefaultGoogleClient).trim() || kDefaultGoogleClient;
    const probed = authenticatedAccounts?.probedClients?.has?.(client) === true;
    if (!probed) return Boolean(account.authenticated);
    return accountIsAuthenticated({ account, authenticatedAccounts });
  };

  const accountIsAuthenticated = ({ account, authenticatedAccounts }) =>
    authenticatedAccounts.some(
      (entry) =>
        String(entry.email || "").trim().toLowerCase() === String(account.email || "").trim().toLowerCase() &&
        String(entry.client || kDefaultGoogleClient).trim() === String(account.client || kDefaultGoogleClient).trim() &&
        (entry.valid !== false),
    );

  const getSelectedAccount = ({ state, accountId, fallbackToFirst = true }) => {
    if (accountId) {
      return getGoogleAccountById(state, accountId);
    }
    return fallbackToFirst ? listGoogleAccounts(state)[0] || null : null;
  };

  const clearStoredGoogleAuthForEmail = async ({
    email,
    preferredClient = kDefaultGoogleClient,
    extraClients = [],
  }) => {
    const normalizedEmail = String(email || "").trim();
    if (!normalizedEmail) return;
    const clientCandidates = new Set([
      kDefaultGoogleClient,
      preferredClient,
      ...extraClients,
    ]);
    for (const clientName of clientCandidates) {
      const safeClientName =
        String(clientName || "").trim() || kDefaultGoogleClient;
      const clientArg =
        safeClientName === kDefaultGoogleClient
          ? ""
          : `--client ${quoteShellArg(safeClientName)} `;
      await gogCmd(
        `${clientArg}auth remove ${quoteShellArg(normalizedEmail)} --force`,
        { quiet: true },
      );
    }
  };

  const ensureClientCredentials = ({ client, clientId, clientSecret, req }) => {
    const credentialsPath = gogClientCredentialsPath(client);
    fs.mkdirSync(GOG_CONFIG_DIR, { recursive: true });
    const credentials = {
      web: {
        client_id: clientId,
        client_secret: clientSecret,
        auth_uri: "https://accounts.google.com/o/oauth2/auth",
        token_uri: "https://oauth2.googleapis.com/token",
        redirect_uris: [`${getBaseUrl(req)}/auth/google/callback`],
      },
    };
    // client_secret is a credential: atomic 0600 write, never a torn or
    // world-readable file.
    writeFileAtomic(credentialsPath, JSON.stringify(credentials, null, 2), {
      mode: 0o600,
    });
    return credentialsPath;
  };

  app.get("/api/google/accounts", wrapAsync(async (req, res) => {
    const state = readState();
    const authenticatedAccounts = await listAuthenticatedAccounts(state);
    const accounts = listGoogleAccounts(state).map((account) => {
      const activeScopes = account.services || [];
      const services = uniqueServiceLabels(activeScopes).join(", ");
      const hasCredentials = fs.existsSync(gogClientCredentialsPath(account.client));
      return {
        ...account,
        services,
        activeScopes,
        hasCredentials,
        authenticated: hasCredentials && resolveAuthenticated({ account, authenticatedAccounts }),
      };
    });
    res.json({
      ok: true,
      hasCompanyCredentials: fs.existsSync(gogClientCredentialsPath(kDefaultGoogleClient)),
      hasPersonalCredentials: fs.existsSync(gogClientCredentialsPath("personal")),
      redirectUri: `${getBaseUrl(req)}/auth/google/callback`,
      accounts,
    });
  }));

  app.get("/api/google/status", wrapAsync(async (req, res) => {
    if (!(await isGatewayRunning())) {
      return res.json({
        hasCredentials: false,
        authenticated: false,
        email: "",
        services: "",
        activeScopes: [],
      });
    }
    const state = readState();
    const selected = getSelectedAccount({
      state,
      accountId: String(req.query.accountId || ""),
      fallbackToFirst: true,
    });
    if (!selected) {
      return res.json({
        hasCredentials: false,
        authenticated: false,
        email: "",
        services: "",
        activeScopes: [],
      });
    }
    const authenticatedAccounts = await listAuthenticatedAccounts(state);
    const activeScopes = selected.services || [];
    const services = uniqueServiceLabels(activeScopes).join(", ");
    const hasCredentials = fs.existsSync(gogClientCredentialsPath(selected.client));
    res.json({
      accountId: selected.id,
      client: selected.client,
      personal: selected.personal,
      hasCredentials,
      authenticated:
        hasCredentials && resolveAuthenticated({ account: selected, authenticatedAccounts }),
      email: selected.email,
      services,
      activeScopes,
    });
  }));

  app.get("/api/google/credentials", (req, res) => {
    const state = readState();
    const accountId = String(req.query.accountId || "").trim();
    const requestedClient = String(req.query.client || "").trim();
    if (requestedClient && !isValidGoogleClientName(requestedClient)) {
      logRejectedInput({ req, field: "client", reason: "invalid_shape", value: requestedClient });
      return res.status(400).json({ ok: false, error: "Invalid client name" });
    }
    const account = accountId ? getGoogleAccountById(state, accountId) : null;
    const client =
      String(account?.client || requestedClient || kDefaultGoogleClient).trim()
      || kDefaultGoogleClient;
    const credentials = readGoogleCredentials(client);
    const hasCredentials = Boolean(credentials.clientId && credentials.clientSecret);
    res.json({
      ok: true,
      client,
      hasCredentials,
      clientId: credentials.clientId || "",
      clientSecret: credentials.clientSecret || "",
    });
  });

  app.post("/api/google/credentials", wrapAsync(async (req, res) => {
    const body = req.body || {};
    const clientId = String(body.clientId || "").trim();
    const clientSecret = String(body.clientSecret || "").trim();
    const email = String(body.email || "").trim();
    const accountId = String(body.accountId || "").trim();
    const personal = Boolean(body.personal);
    const client = String(body.client || (personal ? "personal" : kDefaultGoogleClient)).trim()
      || kDefaultGoogleClient;
    if (!isValidGoogleClientName(client)) {
      logRejectedInput({ req, field: "client", reason: "invalid_shape", value: client });
      return res.status(400).json({ ok: false, error: "Invalid client name" });
    }
    if (!clientId || !clientSecret || !email) {
      return res.json({ ok: false, error: "Missing fields" });
    }

    try {
      const state = readState();
      const existing = accountId ? getGoogleAccountById(state, accountId) : null;
      const legacyClientsForEmail = listGoogleAccounts(state)
        .filter(
          (entry) =>
            String(entry.email || "").trim().toLowerCase() ===
            email.toLowerCase(),
        )
        .map((entry) => String(entry.client || kDefaultGoogleClient).trim());
      await clearStoredGoogleAuthForEmail({
        email,
        preferredClient: client,
        extraClients: [
          ...legacyClientsForEmail,
          String(existing?.client || "").trim(),
        ],
      });
      const credentialsPath = ensureClientCredentials({
        client,
        clientId,
        clientSecret,
        req,
      });
      const command = client === kDefaultGoogleClient
        ? `auth credentials set ${quoteShellArg(credentialsPath)}`
        : `--client ${quoteShellArg(client)} auth credentials set ${quoteShellArg(credentialsPath)}`;
      const result = await gogCmd(command, { quiet: true });
      if (!result.ok) {
        throw new Error(result.stderr || "Failed to set Google client credentials");
      }

      // Locked upsert against fresh state: clearStoredGoogleAuthForEmail and
      // the credentials-set gogCmd above are multi-second awaits during which a
      // concurrent OAuth-callback completion may have mutated state — a plain
      // saveState(upsert(staleRead)) would clobber it. Identity (id/personal)
      // is decided from the pre-await read (stable for this request).
      const resolvedId = existing?.id || accountId || createGoogleAccountId();
      const resolvedServices = body.services || existing?.services || kDefaultGoogleScopes;
      let account;
      updateState((current) => {
        const merged = upsertGoogleAccount({
          state: current,
          maxAccounts: kMaxGoogleAccounts,
          account: {
            id: resolvedId,
            email,
            personal,
            client,
            services: resolvedServices,
            authenticated: false,
          },
        });
        account = merged.account;
        return merged.state;
      });
      syncBootstrapTools(req);

      res.json({ ok: true, accountId: account.id, account });
    } catch (err) {
      if (sendIfConfigUnreadable(res, err, { status: 409 })) return;
      console.error("[alphaclaw] Failed to save Google credentials:", err);
      res.json({ ok: false, error: err.message });
    }
  }));

  app.post("/api/google/accounts", (req, res) => {
    const body = req.body || {};
    const email = String(body.email || "").trim();
    const accountId = String(body.accountId || "").trim();
    const personal = Boolean(body.personal);
    const client = String(body.client || (personal ? "personal" : kDefaultGoogleClient)).trim()
      || kDefaultGoogleClient;
    if (!isValidGoogleClientName(client)) {
      logRejectedInput({ req, field: "client", reason: "invalid_shape", value: client });
      return res.status(400).json({ ok: false, error: "Invalid client name" });
    }
    if (!email) {
      return res.json({ ok: false, error: "Missing fields" });
    }
    if (!fs.existsSync(gogClientCredentialsPath(client))) {
      return res.json({
        ok: false,
        error: "Credentials missing for selected client. Save credentials first.",
      });
    }
    try {
      const state = readState();
      const existing = accountId ? getGoogleAccountById(state, accountId) : null;
      const { state: nextState, account } = upsertGoogleAccount({
        state,
        maxAccounts: kMaxGoogleAccounts,
        account: {
          id: existing?.id || accountId || createGoogleAccountId(),
          email,
          personal,
          client,
          services: body.services || existing?.services || kDefaultGoogleScopes,
          authenticated: Boolean(existing?.authenticated),
        },
      });
      saveState(nextState);
      syncBootstrapTools(req);
      res.json({ ok: true, accountId: account.id, account });
    } catch (err) {
      if (sendIfConfigUnreadable(res, err, { status: 409 })) return;
      res.json({ ok: false, error: err.message });
    }
  });

  app.get("/api/google/check", wrapAsync(async (req, res) => {
    const state = readState();
    const account = getSelectedAccount({
      state,
      accountId: String(req.query.accountId || ""),
      fallbackToFirst: true,
    });
    if (!account) return res.json({ error: "No Google account configured" });

    const enabledServices = uniqueServiceLabels(account.services || []);
    const results = {};
    for (const svc of enabledServices) {
      const cmd = API_TEST_COMMANDS[svc];
      if (!cmd) continue;
      const clientArg =
        account.client === kDefaultGoogleClient
          ? ""
          : `--client ${quoteShellArg(account.client)} `;
      const result = await gogCmd(
        `${clientArg}${cmd} --account ${quoteShellArg(account.email)}`,
        { quiet: true },
      );
      const stderr = result.stderr || "";
      if (stderr.includes("has not been used") || stderr.includes("is not enabled")) {
        const projectMatch = stderr.match(/project=(\d+)/);
        results[svc] = {
          status: "not_enabled",
          enableUrl: getApiEnableUrl(svc, projectMatch?.[1]),
        };
      } else if (result.ok || stderr.includes("not found") || stderr.includes("Not Found")) {
        results[svc] = { status: "ok", enableUrl: getApiEnableUrl(svc) };
      } else {
        results[svc] = {
          status: "error",
          message: result.stderr?.slice(0, 200),
          enableUrl: getApiEnableUrl(svc),
        };
      }
    }
    res.json({ accountId: account.id, email: account.email, results });
  }));

  const disconnects = new Map();

  app.post("/api/google/disconnect", wrapAsync(async (req, res) => {
    const accountId = String(req.body?.accountId || "").trim();
    let state;
    try { state = readGoogleStateForWrite({ fs, statePath: GOG_STATE_PATH }); }
    catch (error) {
      if (sendIfConfigUnreadable(res, error, { status: 409 })) return;
      throw error;
    }
    // The first-account fallback is only safe when it cannot retarget: with
    // multiple accounts, an accountId-less disconnect whose response is lost
    // (proxy timeout, crash) would resolve a DIFFERENT account on each
    // retry, cascade-revoking live tokens. The Setup UI always sends an
    // explicit accountId; agents are told to (admin manifest).
    const accounts = listGoogleAccounts(state);
    if (!accountId && accounts.length > 1) {
      return res.json({
        ok: false,
        error: "accountId is required when multiple Google accounts are configured",
      });
    }
    const account = getSelectedAccount({ state, accountId, fallbackToFirst: true });
    if (!account) return res.json({ ok: true });
    try {
      if (!disconnects.has(account.id)) {
        // Disable local delivery before awaiting either watch cleanup or
        // revocation. The durable result remains visible after a reload.
        updateState((current) => setAccountGmailWatch({ state: current, accountId: account.id, watch: {
          enabled: false,
          remoteOperation: { kind: "disconnect", status: "pending", updatedAt: Date.now() },
        } }).state);
        const revokeAndRemove = async () => {
          await revokeGoogleAccount({ account, gogCmd, withPrivateTokenFile, fs });
          updateState((current) => removeGoogleAccount({ state: current, accountId: account.id }).state);
          syncBootstrapTools(req);
          return { ok: true };
        };
        const perform = runGoogleAccountDisconnect
          ? () => runGoogleAccountDisconnect({ accountId: account.id, run: revokeAndRemove })
          : async () => {
              if (stopGmailWatch) {
                const stopped = await stopGmailWatch({ accountId: account.id });
                if (stopped?.ok === false) throw retryableDisconnectError(stopped.error || "Gmail watch stop failed");
              }
              return revokeAndRemove();
            };
        let work;
        try { work = perform(); } catch (error) { work = Promise.reject(error); }
        const pending = Promise.resolve(work).catch((error) => {
          updateState((current) => setAccountGmailWatch({ state: current, accountId: account.id, watch: {
            enabled: false,
            remoteOperation: { kind: "disconnect", status: "failed", code: error.code || "google_disconnect_failed",
              message: "Google disconnect did not finish. Gmail delivery is disabled; retry disconnecting this account.", updatedAt: Date.now() },
          } }).state);
          throw error;
        }).finally(() => {
          if (disconnects.get(account.id) === pending) disconnects.delete(account.id);
        });
        disconnects.set(account.id, pending);
      }
      res.json(await disconnects.get(account.id));
    } catch (err) {
      if (sendIfConfigUnreadable(res, err, { status: 409 })) return;
      console.error("[alphaclaw] Google disconnect error:", err);
      res.json({
        ok: false, retryable: true, accountId: account.id,
        code: err.code || "google_disconnect_failed",
        error: err.message,
      });
    }
  }));

  // OAuth callback binding (E-C11 + upstream PR #114's pattern, mirrored from
  // codex.js): the callback below bypasses session auth by design (it's a
  // Google redirect), so completion must be bound to a flow an ADMIN started
  // here. The account-linking payload (accountId/client/email/services/
  // redirectUri) is held SERVER-SIDE, keyed by an opaque single-use state —
  // a live state can no longer be decoded, edited, and replayed within its
  // TTL window. In-memory and single-process on purpose (same semantics as
  // the codex flow): a server restart mid-consent voids the flow, visibly.
  const kGooglePendingOauthFlows = new Map();
  const cleanupGoogleOauthFlows = () => {
    const now = Date.now();
    for (const [state, flow] of kGooglePendingOauthFlows.entries()) {
      if (!flow || now - flow.createdAt > kGoogleOauthStateTtlMs) {
        kGooglePendingOauthFlows.delete(state);
      }
    }
  };
  const createGoogleOauthFlow = (flow) => {
    cleanupGoogleOauthFlows();
    while (kGooglePendingOauthFlows.size >= kGoogleOauthMaxPendingFlows) {
      const oldestState = kGooglePendingOauthFlows.keys().next().value;
      kGooglePendingOauthFlows.delete(oldestState);
    }
    const state = crypto.randomBytes(16).toString("hex");
    kGooglePendingOauthFlows.set(state, { ...flow, createdAt: Date.now() });
    return state;
  };
  const consumeGoogleOauthFlow = (state) => {
    cleanupGoogleOauthFlows();
    const key = String(state || "");
    const flow = kGooglePendingOauthFlows.get(key);
    kGooglePendingOauthFlows.delete(key);
    if (!flow || Date.now() - flow.createdAt > kGoogleOauthStateTtlMs) {
      return null;
    }
    return flow;
  };
  // Soft session binding: hash of the requester's setup_token cookie. The
  // callback still works without a session (it must — Google redirects the
  // popup back), but when BOTH hops carry one, they must match.
  const readSessionTokenHash = (req) => {
    const cookieHeader = String(req.headers?.cookie || "");
    const match = cookieHeader.match(/(?:^|;\s*)setup_token=([^;]+)/);
    if (!match) return "";
    let tokenValue = match[1];
    try {
      tokenValue = decodeURIComponent(tokenValue);
    } catch {}
    return crypto.createHash("sha256").update(tokenValue).digest("hex");
  };
  // Google setup is an admin surface (4.6). requireAuth sets the identity;
  // when absent (older test harnesses without the auth layer) fall through.
  const rejectNonAdmin = (req, res) => {
    const role = req.alphaclawIdentity?.role;
    if (role && role !== "admin") {
      res.status(403).json({ error: "Admin access required" });
      return true;
    }
    return false;
  };

  // A same-origin POST from the Setup UI (ALPH-71 L-10): a GET start let any
  // site open a consent screen for a scope set it chose. The answer is the
  // authorize URL, which the UI loads into the popup it opened in the click.
  app.post("/auth/google/start", (req, res) => {
    if (rejectNonAdmin(req, res)) return;
    if (
      classifyBrowserOrigin({
        headers: req.headers,
        trustedOrigin: getTrustedBrowserOrigin(),
        trustForwardedHost: isTrustedProxyPeer(req),
      }) !== "same"
    ) {
      logOriginRefusal({
        surface: "oauth",
        method: req.method,
        path: "/auth/google/start",
        headers: req.headers,
        actor: req.alphaclawIdentity?.kind === "member" ? "member" : "human",
      });
      return res.status(403).json(kOriginMismatchBody);
    }
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const state = readState();
    const requestedAccountId = String(body.accountId || "").trim();
    const requestedClient = String(body.client || "").trim();
    let account = requestedAccountId
      ? getGoogleAccountById(state, requestedAccountId)
      : null;
    if (!account && body.email) {
      account = getGoogleAccountByEmailAndClient(
        state,
        String(body.email || "").trim(),
        requestedClient || kDefaultGoogleClient,
      );
    }
    const client = account?.client || requestedClient || kDefaultGoogleClient;
    const email = account?.email || String(body.email || "").trim();
    // An array or a comma list; any other shape is coerced with String()
    // first, so a nested object never throws (fix wave F209).
    const services = (
      Array.isArray(body.services)
        ? body.services
        : String(
            body.services ||
              (account?.services || kDefaultGoogleScopes).join(","),
          ).split(",")
    )
      .map((scope) => String(scope || "").trim())
      .filter(Boolean);
    try {
      const { clientId } = readGoogleCredentials(client);
      if (!clientId) throw new Error("No client_id found");
      const scopes = [
        ...BASE_SCOPES,
        ...services.map((scope) => SCOPE_MAP[scope]).filter(Boolean),
      ].join(" ");
      const redirectUri = `${getBaseUrl(req)}/auth/google/callback`;
      // The state is opaque; the payload stays server-side. An accountId the
      // start could not resolve is dropped ("") — an unknown id can no longer
      // be planted for the callback to adopt (fresh accounts get a new id).
      const flowState = createGoogleOauthFlow({
        accountId: account?.id || "",
        client,
        email,
        services,
        redirectUri,
        sessionTokenHash: readSessionTokenHash(req),
        resultOrigin: requestBrowserOrigin(req.headers),
      });
      const authUrl = new URL("https://accounts.google.com/o/oauth2/auth");
      authUrl.searchParams.set("client_id", clientId);
      authUrl.searchParams.set("redirect_uri", redirectUri);
      authUrl.searchParams.set("response_type", "code");
      authUrl.searchParams.set("scope", scopes);
      authUrl.searchParams.set("access_type", "offline");
      authUrl.searchParams.set("prompt", "consent");
      authUrl.searchParams.set("state", flowState);
      if (email) authUrl.searchParams.set("login_hint", email);
      res.set("Cache-Control", "no-store");
      res.json({ ok: true, url: authUrl.toString() });
    } catch (err) {
      console.error("[alphaclaw] Failed to start Google auth:", err);
      res.status(500).json({ ok: false, error: err.message || "Could not start Google sign-in" });
    }
  });

  app.get("/auth/google/callback", wrapAsync(async (req, res) => {
    const { code, error, state } = req.query;
    // A denied/aborted consent must not leave a live flow behind: consume the
    // state on every early return so it can never be replayed with a code.
    if (error) {
      if (state) consumeGoogleOauthFlow(state);
      return res.redirect(`/setup?google=error&message=${encodeURIComponent(error)}`);
    }
    if (!code) {
      if (state) consumeGoogleOauthFlow(state);
      return res.redirect("/setup?google=error&message=no_code");
    }

    let flow = null;
    try {
      // A state we did not issue to an admin (or one replayed/expired) must
      // not complete — the callback is reachable without a session (E-C11).
      // Single-use: the consume below deletes the entry before any exchange.
      flow = consumeGoogleOauthFlow(state);
      if (!flow) {
        throw new Error(
          "This sign-in link wasn't started from this dashboard (or expired). Start Google setup again from the dashboard.",
        );
      }
      const callbackSessionHash = readSessionTokenHash(req);
      if (
        flow.sessionTokenHash &&
        callbackSessionHash &&
        !timingSafeStringEqual(callbackSessionHash, flow.sessionTokenHash)
      ) {
        // A different browser session (or a rotated token) is completing a
        // flow it did not start. Fail visibly; restarting the flow is cheap.
        throw new Error(
          "This sign-in link wasn't started from this dashboard (or expired). Start Google setup again from the dashboard.",
        );
      }
      const accountId = String(flow.accountId || "").trim();
      const requestedClient = String(flow.client || "").trim();
      const stateData = readState();
      const existingAccount = accountId
        ? getGoogleAccountById(stateData, accountId)
        : getGoogleAccountByEmailAndClient(
            stateData,
            String(flow.email || "").trim(),
            requestedClient || kDefaultGoogleClient,
          );
      const client = existingAccount?.client || requestedClient || kDefaultGoogleClient;
      const { clientId, clientSecret } = readGoogleCredentials(client);
      if (!clientId || !clientSecret) {
        throw new Error(`Google credentials missing for client "${client}"`);
      }
      // Pinned at start time: the exchange must present the redirect_uri the
      // authorize hop actually used, not one recomputed from this request's
      // Host header (proxy drift would yield an opaque redirect_uri_mismatch).
      const redirectUri =
        flow.redirectUri || `${getBaseUrl(req)}/auth/google/callback`;
      const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          code,
          client_id: clientId,
          client_secret: clientSecret,
          redirect_uri: redirectUri,
          grant_type: "authorization_code",
        }),
      });
      const tokens = await tokenRes.json();
      if (!tokenRes.ok || tokens.error) {
        throw new Error(`Google token error: ${tokens.error_description || tokens.error || "exchange_failed"}`);
      }

      if (!tokens.refresh_token && !existingAccount?.authenticated) {
        throw new Error(
          "No refresh token received. Revoke app access at myaccount.google.com/permissions and retry.",
        );
      }

      // Who actually consented? (fix wave F095) The flow was started for
      // `expectedEmail`; Google lets the user pick ANY signed-in account on the
      // consent screen. Before this check a different account's refresh token
      // was imported and labeled with the expected email. Verify via userinfo
      // whenever we have an access token; a mismatch is a hard, visible
      // rejection (nothing imported, flow consumed). If userinfo is
      // unreachable we log and proceed on the expected email — a network blip
      // must not block connecting, and gog's own auth list re-probes later.
      const expectedEmail = String(existingAccount?.email || flow.email || "").trim();
      let consentedEmail = "";
      if (tokens.access_token) {
        try {
          const infoRes = await fetch("https://www.googleapis.com/oauth2/v2/userinfo", {
            headers: { Authorization: `Bearer ${tokens.access_token}` },
          });
          const info = await infoRes.json();
          consentedEmail = String(info?.email || "").trim();
        } catch (error) {
          console.warn(
            `[alphaclaw] Google OAuth: could not verify the consenting account (${error?.message || error}); proceeding on the expected email`,
          );
        }
      }
      if (
        expectedEmail &&
        consentedEmail &&
        consentedEmail.toLowerCase() !== expectedEmail.toLowerCase()
      ) {
        throw new Error(
          `account_mismatch: you signed in to Google as ${consentedEmail}, but this connection was started for ${expectedEmail}. Nothing was saved — sign out of Google in the popup (or choose the right account on the consent screen) and try again.`,
        );
      }
      const email = expectedEmail || consentedEmail;

      if (tokens.refresh_token) {
        const tokenData = {
          email,
          client,
          created_at: new Date().toISOString(),
          refresh_token: tokens.refresh_token,
        };
        const result = await withPrivateTokenFile("token.json", async (tokenFile) => {
          fs.writeFileSync(tokenFile, JSON.stringify(tokenData, null, 2), {
            mode: 0o600,
          });
          const importCmd =
            client === kDefaultGoogleClient
              ? `auth tokens import ${quoteShellArg(tokenFile)}`
              : `--client ${quoteShellArg(client)} auth tokens import ${quoteShellArg(tokenFile)}`;
          return gogCmd(importCmd, { quiet: true });
        });
        if (!result.ok) {
          throw new Error(result.stderr || "Failed to import Google token");
        }
      }

      const requestedServices = Array.isArray(flow.services)
        ? flow.services
        : [];
      const grantedServices = tokens.scope
        ? tokens.scope
            .split(" ")
            .map((scope) => REVERSE_SCOPE_MAP[scope])
            .filter(Boolean)
        : requestedServices;
      // Stable account identity for this flow (id/personal), decided from the
      // pre-exchange read. New id only if this flow has none — a concurrent
      // change can't invent one for us.
      const resolvedAccountId =
        existingAccount?.id || accountId || createGoogleAccountId();
      const resolvedPersonal = Boolean(existingAccount?.personal);
      // Upsert under the state lock, reading fresh inside it: token exchange +
      // import above are multi-second awaits during which a concurrent
      // disconnect may have mutated state. A plain saveState(upsert(staleRead))
      // would clobber that; the locked read-modify-write merges this account
      // into current state and preserves the other side's changes.
      let account;
      updateState((current) => {
        const merged = upsertGoogleAccount({
          state: current,
          maxAccounts: kMaxGoogleAccounts,
          account: {
            id: resolvedAccountId,
            email,
            personal: resolvedPersonal,
            client,
            services: grantedServices.length ? grantedServices : requestedServices,
            authenticated: true,
          },
        });
        account = merged.account;
        return merged.state;
      });
      syncBootstrapTools(req);

      res.send(`<!DOCTYPE html><html><body><script>
      window.opener?.postMessage({ google: 'success', accountId: ${jsStringLiteral(account.id)}, email: ${jsStringLiteral(email)} }, ${openerTargetOrigin(flow.resultOrigin)});
      window.close();
    </script><p>Google connected! You can close this window.</p></body></html>`);
    } catch (err) {
      console.error("[alphaclaw] Google OAuth callback error:", err);
      const message = err.message || "unknown_error";
      res.send(`<!DOCTYPE html><html><body><script>
      window.opener?.postMessage({ google: 'error', message: ${jsStringLiteral(message)} }, ${openerTargetOrigin(flow?.resultOrigin)});
      window.close();
    </script><p>Error: ${htmlText(message)}. You can close this window.</p></body></html>`);
    }
  }));
};

module.exports = { registerGoogleRoutes };
