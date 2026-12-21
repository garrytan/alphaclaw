import { h } from "preact";
import { useState } from "preact/hooks";
import htm from "htm";
import { ActionButton } from "../action-button.js";
import { EmptyState } from "../empty-state.js";
import { RoutePageHeader } from "../page-header.js";
import { BriefingSection, FactRow, StatusDot, ToneWord } from "../relay-tab/parts.js";
import { BlockedPeople } from "./blocked-people.js";
import { DiscoveryImportSection } from "./discovery-import.js";
import { GroupRow } from "./group-row.js";
import { GuestNotesSection } from "./guest-notes.js";
import { ModeChangeDialog } from "./mode-change-dialog.js";
import {
  buildGroupsHeadline,
  countByMode,
  describeGroupGuard,
  describeGroupSearch,
  describeNamesCount,
  describeNamesState,
  describeRulesUnreadable,
  describeRuntimeActivation,
  sortGroupsIntoSections,
} from "./model.js";
import { ProblemCard, kFieldClass } from "./parts.js";
import { useGroupsTab } from "./use-groups-tab.js";

const html = htm.bind(h);

const RulesUnreadable = ({ problem, onReload }) => {
  const view = describeRulesUnreadable(problem);
  return html`
    <section class="groups-problem" role="alert" aria-labelledby="groups-unreadable-title">
      <p class="groups-problem-title" id="groups-unreadable-title">
        <${StatusDot} tone="bad" />
        <${ToneWord} tone="bad">${view.title}</${ToneWord}>
      </p>
      <p>Nothing can be saved, and the block list is left as it is, until telegram/group-rules.json under AlphaClaw's root is fixed or moved aside.</p>
      ${view.detail ? html`<p class="groups-problem-detail font-mono">${view.detail}</p>` : null}
      <ol class="groups-steps">
        ${view.steps.map((step, index) => html`<li key=${index}>${step}</li>`)}
      </ol>
      <div><${ActionButton} tone="secondary" size="sm" idleLabel="Reload" onClick=${onReload} /></div>
    </section>
  `;
};

const GuardBanner = ({ guard }) => html`
  <div class="groups-problem groups-banner" role="status">
    <p class="groups-problem-title">
      <${StatusDot} tone="warn" />
      <${ToneWord} tone="warn">${guard.title}</${ToneWord}>
    </p>
    <p>${guard.reason} ${guard.effect}</p>
  </div>
`;

const RuntimeActivationBanner = ({ issue }) => html`
  <div class="groups-problem groups-activation-banner" role="status">
    <p class="groups-problem-title">
      <${StatusDot} tone=${issue.tone} />
      <${ToneWord} tone=${issue.tone}>${issue.title}</${ToneWord}>
    </p>
    ${issue.detail ? html`<p>${issue.detail}</p>` : null}
    ${issue.action ? html`<p><span class="text-fg-muted">Next: </span>${issue.action}</p>` : null}
  </div>
`;

const kCountOrder = ["waiting", "custom", "approved", "trusted", "silent", "blocked"];
const kCountLabels = { waiting: "waiting for you", custom: "custom", approved: "approved", trusted: "trusted only", silent: "silent", blocked: "blocked" };

// The Groups page (GST-1975 PR 2): every Telegram group your agent was added
// to, sorted by its rule, with the people blocked everywhere at the foot.
export const GroupsTab = ({ accountId = "default" }) => {
  const { data, error, refresh, names, refreshNames } = useGroupsTab({ accountId });
  const refreshAfterSave = () => refresh({ force: true });
  const [change, setChange] = useState(null);
  const [query, setQuery] = useState("");
  const problem = error ? error.problem || { title: String(error.message || error), status: error.status } : null;
  const unreadable = problem?.code === "rules_unreadable";
  const shown = unreadable ? null : data;
  const configured = shown?.configured !== false;
  const search = describeGroupSearch({ groups: shown && configured ? shown.groups : [], query });
  const sections = shown && configured ? sortGroupsIntoSections(search.matches) : [];
  const display = shown?.display || null;
  // With several bots on the box, every ID is shown with the bot account it
  // was listed for.
  const botAccount = display?.multiAccount ? String(display.accountId || accountId) : "";
  const namesNote = configured ? describeNamesState({ display, names }) : null;
  const namesCount = describeNamesCount(shown && configured ? shown.groups : []);
  const hasGroups = Boolean(shown && configured && Array.isArray(shown.groups) && shown.groups.length);
  const guard = configured ? describeGroupGuard(shown?.groupGuard) : null;
  const runtimeIssue = configured ? describeRuntimeActivation(shown?.runtimeActivation) : null;
  const runtimeCounts = shown?.runtimeActivation?.probed ? shown.runtimeActivation.counts || null : null;
  const owners = Array.isArray(shown?.owners) ? shown.owners : [];
  const counts = countByMode(shown?.groups);
  const countLine = kCountOrder
    .filter((id) => counts[id])
    .map((id) => counts[id] + " " + kCountLabels[id])
    .join(" · ");

  return html`
    <div class="groups briefing">
      <${RoutePageHeader}
        routeId="groups"
        actions=${html`<${ActionButton} onClick=${() => refresh()} tone="subtle" size="md" idleLabel="Refresh" />`}
      />
      <div class="relay-lead">
        <p class="briefing-headline">${buildGroupsHeadline({ data: shown, problem })}</p>
        <ul class="relay-facts">
          ${shown && configured && countLine ? html`<${FactRow} tone="neutral" word=${countLine} />` : null}
          ${shown && configured && runtimeCounts?.failed
            ? html`<${FactRow} tone="bad" word="Activation failed">
                ${runtimeCounts.failed} ${runtimeCounts.failed === 1 ? "group rule" : "group rules"} saved on disk failed to activate in OpenClaw.
              </${FactRow}>`
            : shown && configured && runtimeCounts?.pending_activation
              ? html`<${FactRow} tone="warn" word="Pending activation">
                  ${runtimeCounts.pending_activation} ${runtimeCounts.pending_activation === 1 ? "group rule is" : "group rules are"} saved on disk and waiting for OpenClaw to load.
                </${FactRow}>`
              : shown && configured && runtimeCounts?.verified_active
                ? html`<${FactRow} tone="ok" word="Verified active">
                    ${runtimeCounts.verified_active} ${runtimeCounts.verified_active === 1 ? "group rule" : "group rules"} verified in OpenClaw live memory.
                  </${FactRow}>`
                : null}
          ${shown && configured
            ? owners.length
              ? html`<${FactRow} tone="ok" word=${owners.length === 1 ? "Owner" : "Owners"}>
                  Always heard with every tool, in every group:
                  ${owners.map((id, index) => html`${index ? ", " : " "}<code class="font-mono">${id}</code>`)}
                </${FactRow}>`
              : html`<${FactRow} tone="warn" word="No owner id">
                  No owner Telegram id is known, so no rule can be saved. Set commands.ownerAllowFrom (or the bot's DM allowFrom) in openclaw.json to your Telegram user id.
                </${FactRow}>`
            : null}
          ${shown && namesNote ? html`<${FactRow} tone=${namesNote.tone} word=${namesNote.word}>${namesNote.text}</${FactRow}>` : null}
          ${shown && configured && shown.accountPolicy !== "allowlist"
            ? html`<${FactRow} tone="warn" word="Groups are not on an allowlist">
                The bot's groupPolicy is ${JSON.stringify(shown.accountPolicy ?? null)}, so groups without a rule are admitted and no rule can be saved. Set groupPolicy to "allowlist" for this bot in openclaw.json.
              </${FactRow}>`
            : null}
        </ul>
      </div>
      ${unreadable ? html`<${RulesUnreadable} problem=${problem} onReload=${() => refresh()} />` : null}
      ${problem && !unreadable ? html`<${ProblemCard} problem=${problem} />` : null}
      ${guard ? html`<${GuardBanner} guard=${guard} />` : null}
      ${runtimeIssue ? html`<${RuntimeActivationBanner} issue=${runtimeIssue} />` : null}
      ${shown && !configured
        ? html`<${EmptyState}
            title="Telegram is not set up"
            body="Connect a Telegram bot on the Channels page, then add it to a group."
            action=${html`<a class="text-accent-link" href="#/channels">Open Channels</a>`}
          />`
        : null}
      ${hasGroups
        ? html`<div class="groups-search" role="search">
            <div class="groups-search-field">
              <input
                type="search"
                class=${kFieldClass + " groups-search-input"}
                value=${query}
                oninput=${(event) => setQuery(event.target.value)}
                placeholder="Find a group by name or ID"
                aria-label="Find a group by name or ID"
                autocomplete="off"
                autocapitalize="off"
                spellcheck=${false}
                enterkeyhint="search"
              />
              ${query ? html`<button type="button" class="relay-log-toggle groups-search-clear" aria-label="Clear the search" onclick=${() => setQuery("")}>Clear</button>` : null}
            </div>
            <div class="groups-search-meta">
              <p class="groups-search-status text-fg-muted" role="status" aria-live="polite">
                ${search.status}${botAccount ? html` for bot account <code class="font-mono">${botAccount}</code>` : null}
              </p>
              ${display && display.status !== "unavailable" ? html`<p class="groups-names-count text-fg-muted">${namesCount.text}</p>` : null}
              ${display && display.status !== "unavailable"
                ? html`<${ActionButton} tone="subtle" size="sm" loading=${Boolean(names?.busy)} idleLabel="Refresh names" loadingLabel="Looking up…" onClick=${() => refreshNames?.()} />`
                : null}
            </div>
          </div>`
        : null}
      ${hasGroups && search.active && !search.matches.length
        ? html`<p class="groups-search-empty" role="status">
            ${search.empty}${botAccount ? html` This page lists bot account <code class="font-mono">${botAccount}</code>.` : null}
          </p>`
        : null}
      ${shown && configured && !sections.length && !search.active
        ? html`<${EmptyState}
            title="No groups yet"
            body="Add your bot to a Telegram group. It stays silent there and the group shows up here, waiting for you to pick a rule."
          />`
        : null}
      ${sections.map(
        (section) => html`
          <${BriefingSection} key=${section.id} id=${"groups-" + section.id + "-title"} title=${section.title + " (" + section.groups.length + ")"} caption=${section.caption}>
            <ul class="groups-list">
              ${section.groups.map(
                (group) => html`<${GroupRow}
                  key=${group.groupId}
                  group=${group}
                  owners=${owners}
                  accountId=${accountId}
                  botAccount=${botAccount}
                  onChangeMode=${(target, mode) => setChange({ group: target, mode })}
                  onChanged=${refreshAfterSave}
                />`,
              )}
            </ul>
          </${BriefingSection}>
        `,
      )}
      ${shown && configured ? html`<${GuestNotesSection} groups=${shown.groups} />` : null}
      <${DiscoveryImportSection} accountId=${accountId} />
      ${shown && configured
        ? html`<${BlockedPeople} blockedSenders=${shown.blockedSenders} revision=${shown.blockedSendersRevision} owners=${owners} guard=${guard} onChanged=${refreshAfterSave} />`
        : null}
      ${change
        ? html`<${ModeChangeDialog}
            group=${change.group}
            mode=${change.mode}
            accountId=${accountId}
            owners=${owners}
            onClose=${() => setChange(null)}
            onSaved=${refreshAfterSave}
          />`
        : null}
    </div>
  `;
};

