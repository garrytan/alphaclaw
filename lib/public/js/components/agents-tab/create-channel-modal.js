import { h } from "preact";
import htm from "htm";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { ActionButton } from "../action-button.js";
import { CloseIcon, FileCopyLineIcon } from "../icons.js";
import { ModalShell } from "../modal-shell.js";
import { PageHeader } from "../page-header.js";
import { SecretInput } from "../secret-input.js";
import { fetchChannelAccountToken } from "../../lib/api.js";
import { copyWithToast } from "../../lib/clipboard.js";
import { isSingleAccountChannelProvider } from "../../lib/channel-provider-availability.js";
import { ALL_CHANNELS, getChannelMeta } from "../channels/index.js";
import { ChannelCreateProgress } from "../channels/create-progress/index.js";
import { canHideChannelCreate, describeChannelCreateTitle } from "../channels/create-progress/model.js";
import {
  kChannelExtraEnvKeys,
  slugifyChannelAccountId,
  deriveChannelEnvKey,
  deriveChannelExtraEnvKey,
  isMaskedTokenValue,
} from "./create-channel/channel-env-keys.js";
import {
  kSlackBotScopes,
  kSlackInstructionsLink,
  buildSlackManifest,
} from "./create-channel/slack-manifest.js";

const html = htm.bind(h);

export const CreateChannelModal = ({
  visible = false,
  loading = false,
  createLoadingLabel = "Creating…",
  agents = [],
  existingChannels = [],
  mode = "create",
  account = null,
  initialAgentId = "",
  initialProvider = "",
  onClose = () => {},
  onSubmit = async () => {},
  // The channel add in flight or just finished (create mode only): while it
  // is set, the modal shows live progress instead of the form.
  createOperation = null,
  onBackToForm = null,
  onLinkAccount = null,
  onRestartGateway = null,
}) => {
  const isEditMode = mode === "edit";
  const [provider, setProvider] = useState("telegram");
  const [name, setName] = useState("");
  const [token, setToken] = useState("");
  const [initialToken, setInitialToken] = useState("");
  const [appToken, setAppToken] = useState("");
  const [agentId, setAgentId] = useState("");
  const [error, setError] = useState("");
  const [nameEditedManually, setNameEditedManually] = useState(false);
  const [loadingToken, setLoadingToken] = useState(false);
  const [tokenLoadFailed, setTokenLoadFailed] = useState(false);
  // Slack/ClickClack per-account option toggles (3.1/5.1). These MUST be
  // declared unconditionally (never after the `if (!visible) return null`
  // early return below) and MUST reset per modal session — the modal stays
  // mounted across close/reopen, so a stale toggle from a previous account
  // would otherwise leak into the next submit. Reset lives in the main
  // open/account-change effect (closing nulls lastInitKeyRef, so every
  // reopen re-inits). Tri-state so "default" never writes a value the
  // operator didn't choose.
  const [statusReactions, setStatusReactions] = useState("default");
  const [commandMenu, setCommandMenu] = useState("default");
  const [allowBots, setAllowBots] = useState("default");

  // The initializer must run only when the modal opens (or the edited account
  // changes), never when background refreshes swap the agents/channels list
  // identities — that used to reset an open form mid-edit. Lists are read
  // through refs so they can stay out of the effect deps.
  // Back to form (after a refused add) returns focus to the first field
  // instead of leaving it on the removed button.
  const formRef = useRef(null);
  const hadCreateOperationRef = useRef(false);
  const hasCreateOperation = !isEditMode && !!createOperation;
  useEffect(() => {
    const returning = hadCreateOperationRef.current && !hasCreateOperation;
    hadCreateOperationRef.current = hasCreateOperation;
    if (visible && returning) formRef.current?.querySelector?.("input")?.focus?.({ preventScroll: true });
  }, [visible, hasCreateOperation]);
  const initInputsRef = useRef(null);
  initInputsRef.current = { agents, existingChannels, initialAgentId };
  const lastInitKeyRef = useRef(null);

  const accountInitKey = isEditMode
    ? `edit:${String(account?.provider || "").trim()}:${String(account?.id || "").trim()}`
    : `create:${String(initialProvider || "").trim()}`;

  useEffect(() => {
    if (!visible) {
      lastInitKeyRef.current = null;
      return;
    }
    if (lastInitKeyRef.current === accountInitKey) return;
    lastInitKeyRef.current = accountInitKey;
    const { agents: agentList, existingChannels: channelList, initialAgentId: openAgentId } =
      initInputsRef.current;
    const nextProvider = isEditMode
      ? String(account?.provider || "").trim() || "telegram"
      : ALL_CHANNELS.includes(initialProvider)
        ? initialProvider
        : ALL_CHANNELS[0] || "telegram";
    const providerLabel = getChannelMeta(nextProvider).label || "Channel";
    const nextSelectedChannel =
      channelList.find(
        (entry) =>
          String(entry?.channel || "").trim() ===
          String(nextProvider || "").trim(),
      ) || null;
    const nextProviderHasAccounts =
      Array.isArray(nextSelectedChannel?.accounts) &&
      nextSelectedChannel.accounts.length > 0;
    const nextName = isEditMode
      ? String(account?.name || "").trim() || providerLabel
      : nextProviderHasAccounts
        ? ""
        : providerLabel;
    const nextAgentId = isEditMode
      ? String(account?.ownerAgentId || "").trim() ||
        String(openAgentId || "").trim() ||
        String(agentList[0]?.id || "").trim()
      : String(openAgentId || "").trim() ||
        String(agentList[0]?.id || "").trim();
    setProvider(nextProvider);
    setName(nextName);
    const nextToken = isEditMode
      ? (() => {
          const raw = String(account?.token || "").trim();
          return isMaskedTokenValue(raw) ? "" : raw;
        })()
      : "";
    setToken(nextToken);
    setInitialToken(nextToken);
    setAppToken("");
    setAgentId(nextAgentId);
    setError("");
    setNameEditedManually(isEditMode);
    // Fresh modal session (open or account switch): drop any option toggles
    // carried over from the previously edited account.
    setStatusReactions("default");
    setCommandMenu("default");
    setAllowBots("default");
  }, [visible, accountInitKey, isEditMode, initialProvider, account]);

  const selectedChannel = useMemo(
    () =>
      existingChannels.find(
        (entry) =>
          String(entry?.channel || "").trim() === String(provider || "").trim(),
      ) || null,
    [existingChannels, provider],
  );

  const providerHasAccounts = useMemo(
    () =>
      Array.isArray(selectedChannel?.accounts) &&
      selectedChannel.accounts.length > 0,
    [selectedChannel],
  );
  // No name auto-sync effect: provider is fixed while the modal is open, so
  // the only thing that could re-trigger one is a background channels refresh
  // clobbering the user's draft. The initializer sets the default name.
  const normalizedProvider = String(provider || "").trim();
  const isSingleAccountProvider = isSingleAccountChannelProvider(provider);
  const needsAppToken = normalizedProvider === "slack";
  const isWhatsApp = normalizedProvider === "whatsapp";
  const isClickclack = normalizedProvider === "clickclack";

  // ClickClack guided setup (5.1/D15): the pasted value is treated as a
  // secret — never echoed, cleared after every submit attempt. It may be a
  // setup code or a setup URL.
  const [setupValue, setSetupValue] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const hasSetupValue = !!String(setupValue || "").trim();
  useEffect(() => {
    if (!visible) return;
    setSetupValue("");
    setBaseUrl("");
  }, [visible, provider]);

  const accountId = useMemo(() => {
    if (isEditMode) {
      return String(account?.id || "").trim() || "default";
    }
    if (isSingleAccountProvider) return "default";
    if (!providerHasAccounts) return "default";
    return slugifyChannelAccountId(name);
  }, [name, providerHasAccounts, isEditMode, account, isSingleAccountProvider]);

  const envKey = useMemo(
    () => deriveChannelEnvKey({ provider, accountId }),
    [provider, accountId],
  );
  const extraEnvKey = useMemo(
    () =>
      deriveChannelExtraEnvKey({
        provider,
        accountId,
      }),
    [provider, accountId],
  );
  const slackManifestName = useMemo(() => {
    const normalizedName = String(name || "").trim();
    if (!normalizedName) return "AlphaClaw";
    if (normalizedName.toLowerCase() === "slack") return "AlphaClaw";
    return normalizedName;
  }, [name]);
  const slackManifest = useMemo(
    () => buildSlackManifest(slackManifestName),
    [slackManifestName],
  );

  const accountExists = useMemo(
    () =>
      Array.isArray(selectedChannel?.accounts) &&
      selectedChannel.accounts.some(
        (entry) =>
          String(entry?.id || "").trim() === String(accountId || "").trim(),
      ),
    [selectedChannel, accountId],
  );
  useEffect(() => {
    if (!visible || !isEditMode) return;
    let cancelled = false;
    const loadToken = async () => {
      setLoadingToken(true);
      setTokenLoadFailed(false);
      try {
        const result = await fetchChannelAccountToken({
          provider,
          accountId,
        });
        if (cancelled) return;
        const nextToken = String(result?.token || "");
        const nextAppToken = String(result?.appToken || "");
        setToken(nextToken);
        setInitialToken(nextToken);
        setAppToken(nextAppToken);
      } catch {
        // Keep the fallback value, but say so — a silently blank field reads
        // as "no token configured".
        if (!cancelled) setTokenLoadFailed(true);
      } finally {
        if (!cancelled) {
          setLoadingToken(false);
        }
      }
    };
    loadToken();
    return () => {
      cancelled = true;
    };
  }, [visible, isEditMode, provider, accountId]);

  const canSubmit =
    !!String(provider || "").trim() &&
    !!String(name || "").trim() &&
    !!String(accountId || "").trim() &&
    !!String(agentId || "").trim() &&
    (isEditMode ||
      !!String(token || "").trim() ||
      (isClickclack && hasSetupValue)) &&
    (isEditMode || !needsAppToken || !!String(appToken || "").trim()) &&
    (isEditMode || !accountExists) &&
    !loadingToken;

  if (!visible) return null;

  const closeButton = html`
    <button
      type="button"
      onclick=${onClose}
      class="h-8 w-8 inline-flex items-center justify-center rounded-lg ac-btn-secondary"
      aria-label="Close modal"
    >
      <${CloseIcon} className="w-3.5 h-3.5 text-body" />
    </button>
  `;

  if (!isEditMode && createOperation) {
    // The window cannot be left while the add could still be undone.
    const canHide = canHideChannelCreate(createOperation);
    return html`
      <${ModalShell}
        visible=${visible}
        onClose=${onClose}
        closeOnOverlayClick=${canHide}
        closeOnEscape=${canHide}
        panelClassName="bg-modal border border-border rounded-xl p-6 max-w-lg w-full max-h-[calc(100vh-2rem)] overflow-y-auto space-y-4"
      >
        <${PageHeader} title=${describeChannelCreateTitle(createOperation)} actions=${canHide ? closeButton : null} />
        <${ChannelCreateProgress}
          operation=${createOperation}
          onClose=${onClose}
          onBackToForm=${onBackToForm}
          onLinkAccount=${onLinkAccount}
          onRestartGateway=${onRestartGateway}
        />
      </${ModalShell}>
    `;
  }

  const handleSubmit = async () => {
    if (!String(name || "").trim()) {
      setError("Name is required");
      return;
    }
    if (!String(accountId || "").trim()) {
      setError("Channel id could not be derived from the name");
      return;
    }
    if (
      !isEditMode &&
      !String(token || "").trim() &&
      !(isClickclack && hasSetupValue)
    ) {
      setError(
        isClickclack
          ? "Paste a setup code/URL or fill in the manual token"
          : "Token is required",
      );
      return;
    }
    if (!isEditMode && needsAppToken && !String(appToken || "").trim()) {
      setError("App Token is required for Slack");
      return;
    }
    if (!String(agentId || "").trim()) {
      setError("Agent is required");
      return;
    }
    if (!isEditMode && accountExists) {
      setError("That channel id is already configured for this provider");
      return;
    }

    setError("");
    const trimmedToken = String(token || "").trim();
    const tokenWasUpdated =
      trimmedToken && trimmedToken !== String(initialToken || "").trim();
    const trimmedAppToken = String(appToken || "").trim();
    const trimmedSetupValue = String(setupValue || "").trim();
    const useGuidedClickclack =
      !isEditMode && isClickclack && !!trimmedSetupValue;
    // D15: the setup value is single-use — never keep it around after a
    // submit attempt, success or failure.
    if (useGuidedClickclack) setSetupValue("");
    await onSubmit({
      provider,
      name: String(name || "").trim(),
      accountId,
      agentId,
      ...(useGuidedClickclack
        ? { setupValue: trimmedSetupValue }
        : tokenWasUpdated
          ? { token: trimmedToken }
          : {}),
      ...(!useGuidedClickclack && isClickclack && String(baseUrl || "").trim()
        ? { baseUrl: String(baseUrl).trim() }
        : {}),
      ...(needsAppToken && trimmedAppToken
        ? { appToken: trimmedAppToken }
        : {}),
      ...(isEditMode && provider === "slack" && statusReactions !== "default"
        ? { statusReactions }
        : {}),
      ...(isEditMode && isClickclack && commandMenu !== "default"
        ? { commandMenu }
        : {}),
      ...(isEditMode && isClickclack && allowBots !== "default"
        ? { allowBots }
        : {}),
    });
  };

  return html`
    <${ModalShell}
      visible=${visible}
      onClose=${onClose}
      panelClassName="bg-modal border border-border rounded-xl p-6 max-w-lg w-full max-h-[calc(100vh-2rem)] overflow-y-auto space-y-4"
    >
      <${PageHeader}
        title=${
          isEditMode
            ? "Edit Channel"
            : `Add ${getChannelMeta(provider).label || "Channel"} Channel`
        }
        actions=${closeButton}
      />

      <div class="space-y-3" ref=${formRef}>
        <label class="block space-y-1">
          <span class="text-xs text-fg-muted">Name</span>
          <input
            type="text"
            value=${name}
            onInput=${(event) => {
              setNameEditedManually(true);
              setName(event.target.value);
            }}
            placeholder=${getChannelMeta(provider).label || "Channel"}
            class="w-full bg-field border rounded-lg px-3 py-2 text-sm text-body outline-none focus:border-fg-muted"
          />
        </label>

        <label class="block space-y-1">
          <span class="text-xs text-fg-muted">Id</span>
          <input
            type="text"
            value=${accountId}
            readOnly=${true}
            class="w-full bg-field border rounded-lg px-3 py-2 text-sm font-mono text-fg-muted outline-none"
          />
          <p class="text-xs text-fg-muted">
            ${
              isEditMode
                ? "Channel id is fixed after creation."
                : isSingleAccountProvider
                  ? `${getChannelMeta(provider).label} supports one channel account and uses the default id.`
                  : providerHasAccounts
                    ? "Derived from the channel name."
                    : "First account uses the default id for this provider."
            }
          </p>
        </label>

        ${!isEditMode && isClickclack
          ? html`
              <label class="block space-y-1">
                <span class="text-xs text-fg-muted">
                  ClickClack setup code or URL
                </span>
                <${SecretInput}
                  value=${setupValue}
                  onInput=${(event) => setSetupValue(event.target.value)}
                  placeholder="Paste the code or URL from ClickClack"
                  isSecret=${true}
                  inputClass="w-full bg-field border rounded-lg px-3 py-2 text-sm font-mono text-body outline-none focus:border-fg-muted"
                />
                <p class="text-xs text-fg-muted">
                  Generate it in ClickClack under Workspace settings →
                  Integrations. Codes are single-use and expire in 10 minutes —
                  paste straight in.
                </p>
              </label>
              <p class="text-xs text-fg-muted">
                Or configure manually with a bot token:
              </p>
            `
          : null}
        <label class="block space-y-1">
          <span class="text-xs text-gray-400">
            ${isWhatsApp ? "Owner Number" : needsAppToken ? "Bot Token" : "Token"}
          </span>
          ${isWhatsApp
            ? html`
                <input
                  type="text"
                  value=${token}
                  onInput=${(event) => setToken(event.target.value)}
                  placeholder="+15551234567"
                  class="w-full bg-field border rounded-lg px-3 py-2 text-sm font-mono text-body outline-none focus:border-fg-muted"
                />
              `
            : html`
                <${SecretInput}
                  value=${token}
                  onInput=${(event) => setToken(event.target.value)}
                  placeholder=${token ? "" : "Paste bot token"}
                  loading=${loadingToken}
                  isSecret=${true}
                  inputClass="w-full bg-field border rounded-lg px-3 py-2 text-sm font-mono text-body outline-none focus:border-fg-muted"
                />
              `}
          ${isEditMode && tokenLoadFailed
            ? html`
                <p class="text-xs text-status-warning-muted">
                  Could not load current token — leaving it blank keeps the
                  existing value.
                </p>
              `
            : null}
          <p class="text-xs text-fg-muted">
            ${isWhatsApp
              ? "E.164 format phone number used for allowlist pairing."
              : html`Saved behind the scenes as
                <code class="font-mono text-fg-muted ml-1">${envKey || "CHANNEL_TOKEN"}</code>.`}
          </p>
        </label>

        ${!isEditMode && isClickclack
          ? html`
              <label class="block space-y-1">
                <span class="text-xs text-fg-muted">Base URL (manual setup)</span>
                <input
                  type="text"
                  value=${baseUrl}
                  onInput=${(event) => setBaseUrl(event.target.value)}
                  placeholder="https://your-workspace.clickclack.dev"
                  class="w-full bg-field border rounded-lg px-3 py-2 text-sm font-mono text-body outline-none focus:border-fg-muted"
                />
                <p class="text-xs text-fg-muted">
                  Only needed with a manual token; the setup code/URL carries it.
                </p>
              </label>
            `
          : null}

        ${
          needsAppToken
            ? html`
                <label class="block space-y-1">
                  <span class="text-xs text-fg-muted"
                    >App Token (Socket Mode)</span
                  >
                  <${SecretInput}
                    value=${appToken}
                    onInput=${(event) => setAppToken(event.target.value)}
                    placeholder="xapp-..."
                    isSecret=${true}
                    inputClass="w-full bg-field border rounded-lg px-3 py-2 text-sm font-mono text-body outline-none focus:border-fg-muted"
                  />
                  <p class="text-xs text-fg-muted">
                    Saved behind the scenes as
                    <code class="font-mono text-fg-muted ml-1">
                      ${extraEnvKey || kChannelExtraEnvKeys.slack}
                    </code>
                    .
                  </p>
                </label>
              `
            : null
        }
        ${
          needsAppToken
            ? html`
                <div class="space-y-2">
                  <details
                    class="rounded-lg border border-border bg-field px-3 py-2.5"
                  >
                    <summary
                      class="cursor-pointer text-xs text-body hover:text-body"
                    >
                      <span class="inline-block ml-1">
                        Create app from manifest (recommended)
                      </span>
                    </summary>
                    <div class="mt-2 space-y-2 text-xs text-fg-muted">
                      <div class="flex items-center justify-between gap-3 pt-1">
                        <div class="space-y-0.5">
                          <p class="text-xs text-fg-muted">
                            ${slackManifestName} App Manifest
                          </p>
                        </div>
                        <button
                          type="button"
                          onclick=${() =>
                            copyWithToast(slackManifest, "Slack manifest")}
                          class="text-xs px-2 py-1 rounded-lg ac-btn-cyan inline-flex items-center gap-1.5 shrink-0"
                        >
                          <${FileCopyLineIcon} className="w-3.5 h-3.5" />
                          Copy
                        </button>
                      </div>
                      <pre
                        class="max-h-72 overflow-auto rounded-lg border border-border bg-field p-3 text-xs leading-5 whitespace-pre-wrap break-all font-mono text-body"
                      >
${slackManifest}</pre
                      >
                      <ol
                        class="list-decimal list-inside space-y-1.5 text-xs text-fg-muted"
                      >
                        <li>
                          In Slack, click ${" "}
                          <span class="text-body"
                            >Create app from manifest</span
                          >
                          ${" "} and paste this manifest.
                        </li>
                        <li>
                          Open ${" "}
                          <span class="text-body">Basic Information</span>
                          ${" "} and create an ${" "}
                          <span class="text-body">App-Level Token</span>
                          ${" "} with
                          <code class="font-mono text-fg-muted ml-1"
                            >connections:write</code
                          >.
                        </li>
                        <li>
                          Open ${" "}
                          <span class="text-body">OAuth & Permissions</span>
                          ${" "} and use ${" "}
                          <span class="text-body">Install to Workspace</span>
                          ${" "} or ${" "}
                          <span class="text-body">Reinstall to Workspace</span>
                          ${" "} so Slack issues a bot token.
                        </li>
                        <li>
                          In ${" "}
                          <span class="text-body">OAuth & Permissions</span>
                          ${" "} copy the ${" "}
                          <span class="text-body">Bot User OAuth Token</span>
                          ${" "} (
                          <code class="font-mono text-fg-muted">xoxb-...</code>
                          ).
                        </li>
                        <li>
                          Paste the generated ${" "}
                          <code class="font-mono text-fg-muted">xoxb-...</code>
                          ${" "} and ${" "}
                          <code class="font-mono text-fg-muted">xapp-...</code>
                          ${" "} tokens here.
                        </li>
                      </ol>
                    </div>
                  </details>
                  <details
                    class="rounded-lg border border-border bg-field px-3 py-2.5"
                  >
                    <summary
                      class="cursor-pointer text-xs text-body hover:text-body"
                    >
                      <span class="inline-block ml-1">
                        Manual setup instructions
                      </span>
                    </summary>
                    <div class="mt-2 space-y-2 text-xs text-fg-muted">
                      <p>
                        Use this if you want to configure the Slack app by hand
                        instead of importing a manifest.
                      </p>
                      <ol class="list-decimal list-inside space-y-1.5">
                        <li>
                          In Slack app settings, turn on ${" "}
                          <span class="text-body">Socket Mode</span>.
                        </li>
                        <li>
                          In ${" "}
                          <span class="text-body">App Home</span>, enable
                          <code class="font-mono text-fg-muted ml-1">
                            Allow users to send Slash commands and messages from
                            the messages tab </code
                          >.
                        </li>
                        <li>
                          In ${" "}
                          <span class="text-body">Event Subscriptions</span>,
                          toggle on
                          <code class="font-mono text-fg-muted ml-1"
                            >Subscribe to bot events</code
                          >
                          ${" "} and add
                          <code class="font-mono text-fg-muted ml-1"
                            >message.im</code
                          >.
                        </li>
                        <li>
                          In ${" "}
                          <span class="text-body">OAuth & Permissions</span>,
                          add the bot scopes:
                          <code class="font-mono text-fg-muted ml-1">
                            ${kSlackBotScopes.join(", ")}
                          </code>
                        </li>
                        <li>
                          In ${" "}
                          <span class="text-body">Basic Information</span>,
                          create an App Token (<code
                            class="font-mono text-fg-muted"
                            >xapp-...</code
                          >) with
                          <code class="font-mono text-fg-muted ml-1"
                            >connections:write</code
                          >.
                        </li>
                        <li>
                          Back in ${" "}
                          <span class="text-body">OAuth & Permissions</span>,
                          install or reinstall the app, then copy the ${" "}
                          <span class="text-body">Bot User OAuth Token</span>
                          ${" "} (
                          <code class="font-mono text-fg-muted">xoxb-...</code>
                          ).
                        </li>
                      </ol>
                      <a
                        href=${kSlackInstructionsLink}
                        target="_blank"
                        class="hover:underline"
                        style="color: var(--accent-link)"
                      >
                        Open full Slack setup guide
                      </a>
                    </div>
                  </details>
                </div>
              `
            : null
        }

        <label class="block space-y-1">
          <span class="text-xs text-fg-muted">Agent</span>
          <select
            value=${agentId}
            onInput=${(event) => setAgentId(event.target.value)}
            class="w-full bg-field border rounded-lg px-3 py-2 text-sm text-body outline-none focus:border-fg-muted"
          >
            ${agents.map(
              (agent) => html`
                <option key=${agent.id} value=${agent.id}>
                  ${agent.name || agent.id}
                </option>
              `,
            )}
          </select>
        </label>

        ${
          isEditMode && provider === "slack"
            ? html`
                <label class="block space-y-1">
                  <span class="text-xs text-fg-muted">Progress indicators</span>
                  <select
                    value=${statusReactions}
                    onInput=${(event) => setStatusReactions(event.target.value)}
                    class="w-full bg-field border rounded-lg px-3 py-2 text-sm text-body outline-none focus:border-fg-muted"
                  >
                    <option value="default">Keep current setting</option>
                    <option value="on">Emoji status reactions (queued/thinking/done)</option>
                    <option value="off">Native Slack thread status</option>
                  </select>
                  <span class="text-xs text-fg-muted">
                    OpenClaw 2026.8+ defaults to Slack's native thread status
                    instead of emoji reaction updates. Applies to all Slack
                    accounts.
                  </span>
                </label>
              `
            : null
        }

        ${
          // ClickClack toggles (5.1). Tri-state selects so "keep current"
          // never writes a value the operator didn't choose.
          isEditMode && isClickclack
            ? html`
                <label class="block space-y-1">
                  <span class="text-xs text-fg-muted">Command menu</span>
                  <select
                    value=${commandMenu}
                    onInput=${(event) => setCommandMenu(event.target.value)}
                    class="w-full bg-field border rounded-lg px-3 py-2 text-sm text-body outline-none focus:border-fg-muted"
                  >
                    <option value="default">Keep current setting</option>
                    <option value="on">Publish the command menu in ClickClack</option>
                    <option value="off">Don't publish the command menu</option>
                  </select>
                </label>
                <label class="block space-y-1">
                  <span class="text-xs text-fg-muted">Bot collaboration</span>
                  <select
                    value=${allowBots}
                    onInput=${(event) => setAllowBots(event.target.value)}
                    class="w-full bg-field border rounded-lg px-3 py-2 text-sm text-body outline-none focus:border-fg-muted"
                  >
                    <option value="default">Keep current setting (denied by default)</option>
                    <option value="off">Ignore other bots</option>
                    <option value="mentions">Respond when other bots @mention the agent</option>
                    <option value="on">Respond to any bot message</option>
                  </select>
                  ${allowBots === "on" || allowBots === "mentions"
                    ? html`<span class="text-xs text-status-warning-muted">
                        Other bots can trigger your agent — bot-to-bot loops
                        can burn tokens fast. OpenClaw denies this by default.
                      </span>`
                    : null}
                </label>
              `
            : null
        }

        ${
          !isEditMode && accountExists
            ? html`
                <p class="text-xs text-status-error-muted">
                  ${isSingleAccountProvider
                    ? `${getChannelMeta(provider).label} already has a configured channel account.`
                    : `A ${getChannelMeta(provider).label} account with this id already exists.`}
                </p>
              `
            : null
        }
        ${error ? html`<p class="text-xs text-status-error-muted">${error}</p>` : null}
      </div>

      <div class="flex justify-end gap-2 pt-1">
        <${ActionButton}
          onClick=${onClose}
          disabled=${loading}
          loading=${false}
          tone="secondary"
          size="md"
          idleLabel="Cancel"
        />
        <${ActionButton}
          onClick=${handleSubmit}
          disabled=${loading || !canSubmit}
          loading=${loading}
          tone="primary"
          size="md"
          idleLabel=${isEditMode ? "Save Changes" : "Create Channel"}
          loadingLabel=${isEditMode ? "Saving…" : createLoadingLabel}
        />
      </div>
    </${ModalShell}>
  `;
};
