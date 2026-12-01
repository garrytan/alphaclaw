// Centralized localStorage key registry.
// All standalone localStorage keys used by the Setup UI should be defined here
// so they stay discoverable, consistently prefixed, and free of collisions.
//
// Naming convention: "alphaclaw.<area>.<purpose>"

// --- UI settings (single JSON blob containing sub-keys) ---
export const kUiSettingsStorageKey = "alphaclaw.ui.settings";
export const kThemeStorageKey = "alphaclaw.ui.theme";

// --- Browse / file viewer ---
export const kFileViewerModeStorageKey = "alphaclaw.browse.viewerMode";
export const kEditorSelectionStorageKey = "alphaclaw.browse.editorSelection";
export const kExpandedFoldersStorageKey = "alphaclaw.browse.expandedFolders";

// --- Browse / drafts ---
export const kFileDraftStorageKeyPrefix = "alphaclaw.browse.draft.";
export const kDraftIndexStorageKey = "alphaclaw.browse.draftIndex";

// --- Onboarding ---
export const kOnboardingStorageKey = "alphaclaw.onboarding.state";

// --- Telegram workspace ---
export const kTelegramWorkspaceStorageKey = "alphaclaw.telegram.workspaceState";
export const kTelegramWorkspaceCacheKey = "alphaclaw.telegram.workspaceCache";

// --- Agent sessions (shared across session pickers) ---
// Bump version when session row shape changes so stale cache is not reused.
// v4: rows gained replyAccountId/deliverable and reply targets for
// account-scoped/suffixed/non-telegram keys — pre-fix cached rows carry
// empty reply targets and must not ride the fast-submit window after upgrade.
export const kAgentSessionsCacheKey = "alphaclaw.agent.sessionsCache.v4";
export const kAgentLastSessionKey = "alphaclaw.agent.lastSessionKey";

// --- Chat ---
export const kChatSessionDraftsStorageKey = "alphaclaw.chat.sessionDrafts";
// Durable send outbox (queued/inflight/failed messages survive reloads);
// capped by count AND serialized bytes in send-outbox.js.
export const kChatSendOutboxStorageKey = "alphaclaw.chat.sendOutbox";

// --- General tab "What's next" card ---
// sessionStorage: "Hide for now" is per browser SESSION (never dismiss-forever).
export const kWhatsNextHiddenForSessionKey = "alphaclaw.whatsNext.hiddenForSession";

// --- Envars ---
export const kEnvarsSecretsBannerDismissedKey = "alphaclaw.envars.secretsBannerDismissed";

// --- Features ---
export const kOpenAiCompatApiFeatureCacheKey =
  "alphaclaw.features.openAiCompatApi.enabled";

// --- Server-data caches & member-owned drafts cleared on 401 expiration ---
// Never wipe same-origin /openclaw Control UI storage, UI preferences, or
// unrelated origin keys when a session cookie expires; do clear server caches
// and member-owned chat/file drafts so the next member on a shared browser
// cannot view or resend the prior member's unsent text or file edits.
export const kAuthClearedStorageKeys = [
  kAgentSessionsCacheKey,
  kOpenAiCompatApiFeatureCacheKey,
  kTelegramWorkspaceCacheKey,
  kChatSendOutboxStorageKey,
  kChatSessionDraftsStorageKey,
  kDraftIndexStorageKey,
];
export const kAuthClearedStorageKeyPrefixes = [
  `${kTelegramWorkspaceCacheKey}.`,
  kFileDraftStorageKeyPrefix,
];
