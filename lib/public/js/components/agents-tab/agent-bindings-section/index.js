import { h } from "preact";
import htm from "htm";
import { isChannelProviderDisabledForAdd } from "../../../lib/channel-provider-availability.js";
import { AddChannelMenu } from "../../add-channel-menu.js";
import { ActionButton } from "../../action-button.js";
import { InlineErrorChip } from "../../inline-error-chip.js";
import {
  CREATABLE_CHANNELS,
  ChannelsCard,
  getChannelMeta,
} from "../../channels/index.js";
import { ChannelCreateNotice } from "../../channels/create-progress/index.js";
import { ConfirmDialog } from "../../confirm-dialog.js";
import { AddLineIcon } from "../../icons.js";
import { CreateChannelModal } from "../create-channel-modal.js";
import { ChannelCardItem } from "./channel-item-trailing.js";
import { useAgentBindings } from "./use-agent-bindings.js";
import { useChannelItems } from "./use-channel-items.js";

const html = htm.bind(h);

export const AgentBindingsSection = ({
  agent = {},
  agents = [],
  onSetLocation = () => {},
}) => {
  const {
    agentId,
    agentNameMap,
    channelStatus,
    channels,
    configuredChannelMap,
    configuredChannels,
    channelCreateOperation,
    channelCreateRunning,
    showChannelCreateProgress,
    closeCreateChannelModal,
    createProvider,
    defaultAgentId,
    deletingAccount,
    editingAccount,
    handleCreateChannel,
    handleDeleteChannel,
    handleQuickBind,
    handleUpdateChannel,
    isDefaultAgent,
    loadError,
    loading,
    menuOpenId,
    openCreateChannelModal,
    openDeleteChannelDialog,
    openEditChannelModal,
    pendingBindAccount,
    pendingBindKey,
    requestBindAccount,
    resetChannelCreate,
    retryLoad,
    saving,
    setDeletingAccount,
    setEditingAccount,
    setMenuOpenId,
    setPendingBindAccount,
    showCreateModal,
  } = useAgentBindings({ agent, agents });
  const { mergedChannelItems } = useChannelItems({
    agentId,
    agentNameMap,
    channelStatus,
    configuredChannelMap,
    configuredChannels,
    defaultAgentId,
    isDefaultAgent,
  });

  return html`
    <div class="space-y-3">
      ${loading
        ? html`
            <${ChannelsCard}
              title="Channels"
              items=${[]}
              loadingLabel="Loading channels…"
              actions=${html`
                <div class="relative">
                  <${ActionButton}
                    onClick=${() => {}}
                    disabled=${true}
                    tone="subtle"
                    size="sm"
                    idleIcon=${AddLineIcon}
                    idleIconClassName="h-3.5 w-3.5"
                    iconOnly=${true}
                    title="Add channel"
                    ariaLabel="Add channel"
                    idleLabel="Add channel"
                  />
                </div>
              `}
            />
          `
        : loadError && channels.length === 0
          ? html`
              <div class="bg-surface border border-border rounded-xl p-4 space-y-3">
                <h2 class="card-label">Channels</h2>
                <${InlineErrorChip}
                  error=${loadError}
                  headline="Couldn't load channels."
                  onRetry=${retryLoad}
                />
              </div>
            `
          : html`
            <div class="space-y-3">
              ${channelCreateOperation && !showCreateModal
                ? html`<${ChannelCreateNotice}
                    operation=${channelCreateOperation}
                    onShow=${showChannelCreateProgress}
                  />`
                : null}
              ${loadError
                ? html`
                    <${InlineErrorChip}
                      error=${loadError}
                      headline="Couldn't refresh channels — showing the last loaded state."
                      onRetry=${retryLoad}
                    />
                  `
                : null}
              <${ChannelsCard}
                title="Channels"
                items=${mergedChannelItems}
                loadingLabel="No channels assigned to this agent."
                renderItem=${({ item, channelMeta }) => {
                  if (String(item?.id || "").trim() === "__assigned_elsewhere_toggle") {
                    return null;
                  }
                  return html`<${ChannelCardItem}
                    item=${item}
                    channelMeta=${channelMeta}
                    menuOpenId=${menuOpenId}
                    setMenuOpenId=${setMenuOpenId}
                    openDeleteChannelDialog=${openDeleteChannelDialog}
                    openEditChannelModal=${openEditChannelModal}
                    requestBindAccount=${requestBindAccount}
                    bindPendingKey=${pendingBindKey}
                    bindDisabled=${saving}
                    onSetLocation=${onSetLocation}
                  />`;
                }}
                actions=${html`
                  <${AddChannelMenu}
                    open=${menuOpenId === "__create_channel"}
                    onClose=${() => setMenuOpenId("")}
                    onToggle=${() =>
                      setMenuOpenId((current) =>
                        current === "__create_channel" ? "" : "__create_channel",
                      )}
                    triggerDisabled=${saving || channelCreateRunning}
                    channelIds=${CREATABLE_CHANNELS}
                    getChannelMeta=${getChannelMeta}
                    isChannelDisabled=${(channelId) =>
                      isChannelProviderDisabledForAdd({
                        configuredChannelMap,
                        provider: channelId,
                      })}
                    onSelectChannel=${openCreateChannelModal}
                  />
                `}
              />
            </div>
          `}
      <${CreateChannelModal}
        visible=${showCreateModal}
        loading=${saving}
        agents=${agents}
        existingChannels=${channels}
        initialAgentId=${agentId}
        initialProvider=${createProvider}
        onClose=${closeCreateChannelModal}
        onSubmit=${handleCreateChannel}
        createOperation=${channelCreateOperation}
        onBackToForm=${resetChannelCreate}
      />
      <${CreateChannelModal}
        visible=${!!editingAccount}
        loading=${saving}
        agents=${agents}
        existingChannels=${channels}
        mode="edit"
        account=${editingAccount}
        initialAgentId=${String(editingAccount?.ownerAgentId || agentId || "").trim()}
        initialProvider=${String(editingAccount?.provider || "").trim()}
        onClose=${() => setEditingAccount(null)}
        onSubmit=${handleUpdateChannel}
      />
      <${ConfirmDialog}
        visible=${!!pendingBindAccount}
        title=${`Bind ${String(pendingBindAccount?.name || "this channel").trim()} to ${String(agent?.name || agentId).trim()}?`}
        message=""
        details=${pendingBindAccount
          ? html`
              <p class="text-xs text-fg-muted">
                This will remove access for ${String(
                  pendingBindAccount?.ownerAgentName || "the other agent",
                ).trim()} to this channel.
              </p>
            `
          : null}
        confirmLabel="Bind channel"
        confirmLoadingLabel="Binding…"
        confirmTone="warning"
        confirmLoading=${saving}
        onConfirm=${() => handleQuickBind(pendingBindAccount)}
        onCancel=${() => {
          if (saving) return;
          setPendingBindAccount(null);
        }}
      />
      <${ConfirmDialog}
        visible=${!!deletingAccount}
        title="Delete channel?"
        message=${`Remove ${String(deletingAccount?.name || "this channel").trim()} from your configured channels?`}
        confirmLabel="Delete"
        confirmLoadingLabel="Deleting…"
        confirmTone="warning"
        confirmLoading=${saving}
        onConfirm=${handleDeleteChannel}
        onCancel=${() => {
          if (saving) return;
          setDeletingAccount(null);
        }}
      />
    </div>
  `;
};
