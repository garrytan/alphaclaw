import { h } from "preact";
import { useState } from "preact/hooks";
import htm from "htm";
import { usePolling } from "../../hooks/usePolling.js";
import { UpdateActionButton } from "../update-action-button.js";
import { showToast } from "../toast.js";
import {
  fetchRequiredPluginsStatus,
  overrideRequiredPlugins,
  retryRequiredPlugins,
} from "../../lib/api.js";
import { buildRequiredPluginsBannerModel } from "./helpers.js";

const html = htm.bind(h);
const kPollMs = 15000;

// Required plugins (docs/designs/required-plugins.md): the hold, the
// person-only Retry and "Run without it" actions, and the unverified state.
// Polls every 15 s while the tab is visible; the status read is cheap and
// answers configured:false when the deployment did not set the list.
export const WatchdogRequiredPluginsBanner = () => {
  const poll = usePolling(fetchRequiredPluginsStatus, kPollMs, { cacheKey: "/api/required-plugins/status" });
  const status = poll.data;
  const [busy, setBusy] = useState(null);
  const [confirmingOverride, setConfirmingOverride] = useState(false);

  const run = async (kind) => {
    setBusy(kind);
    try {
      if (kind === "retry") await retryRequiredPlugins();
      else await overrideRequiredPlugins();
      showToast(
        kind === "retry"
          ? "The required plugins loaded; the gateway is starting."
          : "Starting the gateway without the required plugins until the next restart.",
        "success",
      );
    } catch (err) {
      showToast(err?.message || "The action failed.", "error");
    } finally {
      await poll.refresh();
      setBusy(null);
      setConfirmingOverride(false);
    }
  };

  const model = buildRequiredPluginsBannerModel(status);
  if (!model) return null;
  const border = model.tone === "danger" ? "border-red-500/40" : "border-yellow-500/40";
  const dot = model.tone === "danger" ? "bg-red-500" : "bg-yellow-500";

  return html`
    <div class=${"bg-surface border rounded-xl p-4 " + border} data-testid="required-plugins-banner" data-kind=${model.kind}>
      <div class="flex flex-wrap items-start justify-between gap-3">
        <div class="min-w-0">
          <div class="flex items-center gap-2">
            <span class=${"w-2 h-2 rounded-full animate-pulse " + dot}></span>
            <span class="text-sm font-medium">${model.title}</span>
          </div>
          <p class="mt-1 text-sm text-muted">${model.body}</p>
        </div>
        ${model.canRetry || model.canOverride
          ? html`<div class="flex flex-wrap gap-2">
              ${model.canRetry
                ? html`<${UpdateActionButton}
                    onClick=${() => run("retry")}
                    loading=${busy === "retry"}
                    disabled=${Boolean(busy)}
                    warning=${true}
                    idleLabel="Retry"
                    loadingLabel="Checking…"
                  />`
                : null}
              ${model.canOverride
                ? html`<${UpdateActionButton}
                    onClick=${() => (confirmingOverride ? run("override") : setConfirmingOverride(true))}
                    loading=${busy === "override"}
                    disabled=${Boolean(busy)}
                    warning=${true}
                    idleLabel=${confirmingOverride ? "Confirm: run without it until restart" : "Run without it until the next restart"}
                    loadingLabel="Starting…"
                  />`
                : null}
            </div>`
          : null}
      </div>
    </div>
  `;
};
