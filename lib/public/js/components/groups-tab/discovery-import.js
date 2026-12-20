import { h } from "preact";
import htm from "htm";
import { ActionButton } from "../action-button.js";
import { InlineErrorChip } from "../inline-error-chip.js";
import { formatLocaleDateTime } from "../../lib/format.js";
import {
  describeGrants,
  describeImportResult,
  describeImportedRow,
  describeListPage,
  describeResultCount,
  describeTopic,
  describeTopicsPage,
  formatImportBytes,
  hasImport,
  kBotStatusSourceNote,
  kImportIntro,
} from "./discovery-import-model.js";
import { kFieldClass, ProblemCard } from "./parts.js";
import { useDiscoveryImport } from "./use-discovery-import.js";

const html = htm.bind(h);

const kTagClass = "text-xs text-fg-muted border border-border rounded px-1.5 py-0.5";
const kWarnClass = "text-sm text-tone-warn break-words";
const kFormatOptions = { formatWhen: (value) => formatLocaleDateTime(value) };
const problemOf = (error) => error?.problem || { title: String(error?.message || error) };

const Pager = ({ view, label, disabled, onPage }) =>
  view.hasPrev || view.hasNext
    ? html`<div class="flex flex-wrap items-center gap-2 min-w-0">
        <${ActionButton} tone="secondary" size="sm" disabled=${disabled || !view.hasPrev} idleLabel=${"Previous " + label} onClick=${() => onPage(view.page - 1)} />
        <${ActionButton} tone="secondary" size="sm" disabled=${disabled || !view.hasNext} idleLabel=${"Next " + label} onClick=${() => onPage(view.page + 1)} />
      </div>`
    : null;

const ImportedTopics = ({ row, topicState, onToggle, onPage }) => {
  if (!row.isForum || !row.topics) return null;
  const open = topicState?.open === true;
  const page = describeTopicsPage(topicState?.pagination);
  return html`
    <div class="flex flex-col gap-2 min-w-0" data-imported-topics=${row.chatId}>
      <div class="flex flex-wrap items-center gap-2 min-w-0">
        <span class="text-sm text-body">${row.topics.text}</span>
        ${row.topics.total
          ? html`<${ActionButton}
              tone="secondary"
              size="sm"
              loading=${open && topicState?.loading === true && !topicState?.items}
              loadingLabel="Loading topics…"
              idleLabel=${open ? "Hide topics" : "Show topics"}
              onClick=${onToggle}
            />`
          : null}
      </div>
      ${row.topics.warning ? html`<p class=${kWarnClass} data-topic-warning>${row.topics.warning}</p>` : null}
      ${open && topicState?.error
        ? html`<${InlineErrorChip} error=${topicState.error} headline="Couldn't load these topics." onRetry=${() => onPage(topicState?.pagination?.page || 1)} />`
        : null}
      ${open && topicState?.items
        ? html`
            <p class="text-xs text-fg-muted" role="status" data-topics-range>${page.text}</p>
            <ul class="flex flex-col gap-1 min-w-0">
              ${topicState.items.map((topic) => {
                const item = describeTopic(topic);
                return html`<li class="flex flex-wrap items-center gap-2 min-w-0 text-sm" key=${item.topicId}>
                  <span class="break-words min-w-0">${item.title}</span>
                  <code class="font-mono text-xs text-fg-muted">${item.topicId}</code>
                  ${item.marks.map((mark) => html`<span class=${kTagClass} key=${mark}>${mark}</span>`)}
                </li>`;
              })}
            </ul>
            <${Pager} view=${page} label="topics" disabled=${topicState.loading === true} onPage=${onPage} />
          `
        : null}
    </div>
  `;
};

const ImportedRow = ({ item, topicState, onToggleTopics, onTopicsPage }) => {
  const row = describeImportedRow(item, kFormatOptions);
  return html`
    <li class="ac-surface-inset border border-border rounded-lg px-3 py-3 flex flex-col gap-2 min-w-0" data-imported-chat=${row.chatId}>
      <div class="flex flex-wrap items-center gap-2 min-w-0">
        <span class="text-sm text-bright break-words min-w-0">${row.name}</span>
        <span class=${kTagClass}>${row.kind}</span>
        ${row.archived ? html`<span class=${kTagClass}>Archived</span>` : null}
      </div>
      <code class="font-mono text-xs text-fg-muted break-all">${row.chatId}</code>
      ${row.fileName ? html`<p class="text-xs text-fg-muted break-words">Name in the file: ${row.fileName}</p>` : null}
      ${row.inactiveText ? html`<p class=${kWarnClass}>${row.inactiveText}</p>` : null}
      ${row.migrationText ? html`<p class="text-sm text-fg-muted break-words">${row.migrationText}</p>` : null}
      ${row.nameWarnings.map((warning) => html`<p class=${kWarnClass} key=${warning}>${warning}</p>`)}
      <dl class="flex flex-col gap-2 min-w-0">
        <div class="min-w-0" data-fact="visible-to-you">
          <dt class="text-xs text-fg-muted">${row.visible.label}</dt>
          <dd class="text-sm text-body break-words">${row.visible.text}</dd>
        </div>
        <div class="min-w-0" data-fact="bot-status" data-bot-listed=${row.bot.listed ? "yes" : "no"}>
          <dt class="text-xs text-fg-muted">${row.bot.label}</dt>
          <dd class="text-sm text-body break-words">${row.bot.text}</dd>
          <dd class=${row.bot.listed ? "text-xs text-fg-muted break-words" : kWarnClass}>${row.bot.note}</dd>
        </div>
      </dl>
      <${ImportedTopics} row=${row} topicState=${topicState} onToggle=${onToggleTopics} onPage=${onTopicsPage} />
    </li>
  `;
};

const ImportForm = ({ state }) => html`
  <div class="flex flex-col gap-2 min-w-0" data-discovery-import-form>
    <label class="flex flex-col gap-1 min-w-0 text-sm text-body">
      <span>Directory file (.json, up to 1 MiB)</span>
      <input
        type="file"
        accept=".json,application/json"
        class="text-sm text-fg-muted w-full max-w-full min-w-0"
        disabled=${state.importing}
        onchange=${(event) => state.chooseFile(event.target.files?.[0] || null)}
      />
    </label>
    ${state.file
      ? html`<p class="text-xs text-fg-muted break-all" role="status">Ready to import: ${state.file.name} (${formatImportBytes(state.file.size)})</p>`
      : null}
    ${state.fileError ? html`<p class="text-sm text-tone-bad break-words" role="alert" data-file-refusal>${state.fileError}</p>` : null}
    ${state.importError ? html`<${ProblemCard} problem=${problemOf(state.importError)} action="import" />` : null}
    <div class="flex flex-wrap items-center gap-2 min-w-0">
      <${ActionButton}
        tone="primary"
        size="sm"
        disabled=${!state.file}
        loading=${state.importing}
        loadingLabel="Importing…"
        idleLabel="Import"
        onClick=${state.runImport}
      />
      <${ActionButton} tone="secondary" size="sm" disabled=${state.importing} idleLabel="Close" onClick=${() => state.setOpen(false)} />
    </div>
  </div>
`;

export const DiscoveryImportView = ({ state }) => {
  const imported = hasImport(state.data);
  const grants = describeGrants(state.data?.grants, kFormatOptions);
  const items = Array.isArray(state.data?.items) ? state.data.items : [];
  const page = describeListPage(state.data?.pagination);
  const resultText = describeImportResult(state.importResult);
  return html`
    <section class="bg-surface border border-border rounded-xl p-4 flex flex-col gap-3 min-w-0" data-discovery-import aria-labelledby="groups-discovery-import-title">
      <h2 class="groups-subtitle" id="groups-discovery-import-title">Names from a directory file</h2>
      <p class="text-sm text-fg-muted break-words">${kImportIntro}</p>
      ${state.open
        ? html`<${ImportForm} state=${state} />`
        : html`<div><${ActionButton} tone="secondary" size="sm" idleLabel="Import names from a directory file" onClick=${() => state.setOpen(true)} /></div>`}
      ${resultText ? html`<p class="text-sm text-body break-words" role="status" data-import-result>${resultText}</p>` : null}
      ${state.notice ? html`<p class="text-sm text-body break-words" role="status" data-import-notice>${state.notice}</p>` : null}
      ${state.listError
        ? html`<${InlineErrorChip}
            error=${state.listError}
            headline=${state.loaded ? "Couldn't refresh the imported names. Showing the last list that loaded." : "Couldn't load the imported names."}
            onRetry=${state.retry}
          />`
        : null}
      ${!state.loaded && state.loading ? html`<p class="text-sm text-fg-muted" role="status">Loading imported names…</p>` : null}
      ${state.loaded && imported
        ? html`
            <div class="flex flex-col gap-1 min-w-0" data-import-grants>
              ${grants.map(
                (grant) => html`<div class="flex flex-col gap-1 min-w-0" key=${grant.grantId}>
                  <p class="text-xs text-fg-muted break-words">${grant.text}</p>
                  ${grant.warning ? html`<p class=${kWarnClass} data-grant-warning>${grant.warning}</p>` : null}
                </div>`,
              )}
            </div>
            <p class="text-xs text-fg-muted break-words" data-bot-status-source>${kBotStatusSourceNote}</p>
            <input
              type="search"
              class=${kFieldClass + " w-full max-w-full min-w-0"}
              placeholder="Search imported names"
              aria-label="Search imported names, chat IDs or topics"
              maxlength="200"
              value=${state.q}
              oninput=${(event) => state.search(event.target.value)}
            />
            <p class="text-sm text-fg-muted break-words" role="status" aria-live="polite" data-import-count>
              ${describeResultCount(state.data?.pagination, state.data?.filters?.q ?? state.q)}${page.text ? " " + page.text + "." : ""}
            </p>
            <ul class="flex flex-col gap-2 min-w-0" data-imported-list>
              ${items.map(
                (item) => html`<${ImportedRow}
                  key=${item.grantId + ":" + item.chatId}
                  item=${item}
                  topicState=${state.topics[String(item.chatId)] || null}
                  onToggleTopics=${() => state.toggleTopics(item.chatId, item.grantId)}
                  onTopicsPage=${(next) => state.loadTopics(item.chatId, item.grantId, next)}
                />`,
              )}
            </ul>
            <${Pager} view=${page} label="page" disabled=${state.loading} onPage=${state.goToPage} />
            ${state.clearError ? html`<${ProblemCard} problem=${problemOf(state.clearError)} action="clear" />` : null}
            <div>
              <${ActionButton}
                tone="danger"
                size="sm"
                loading=${state.clearing}
                loadingLabel="Clearing…"
                idleLabel="Clear imported names"
                onClick=${state.clear}
              />
            </div>
          `
        : null}
    </section>
  `;
};

export const DiscoveryImportSection = ({ accountId = "default" }) => {
  const state = useDiscoveryImport({ accountId });
  return html`<${DiscoveryImportView} state=${state} />`;
};
