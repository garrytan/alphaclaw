import { h } from "preact";
import { useState } from "preact/hooks";
import htm from "htm";
import { ActionButton } from "../action-button.js";
import { InlineErrorChip } from "../inline-error-chip.js";
import { SegmentedControl } from "../segmented-control.js";
import { groupName, parsePersonInput } from "./model.js";
import { describePeopleView, isPicked, offeredName, setPickedScope, togglePicked } from "./people-model.js";
import { kFieldClass } from "./parts.js";
import { useGroupPeople } from "./use-group-people.js";

const html = htm.bind(h);

const kScopeOptions = [
  { value: "conversation", label: "Conversation", title: "Can talk; no tools" },
  { value: "actions", label: "Actions", title: "Can talk and make your agent use tools" },
];

const PickedScope = ({ person, picked, disabled, onChange }) => {
  const entry = picked.find((item) => String(item.id) === String(person.id));
  if (!entry) return null;
  return html`<${SegmentedControl}
    options=${kScopeOptions}
    value=${entry.scope}
    disabled=${disabled}
    onChange=${(scope) => onChange(setPickedScope(picked, person.id, scope))}
  />`;
};

// Pick trusted people by name (TG-28393 v3). Ticked people travel with the
// group's own preview, confirm and save, so the group and its people are
// approved together. The owner and the bot are never offered.
export const PeoplePicker = ({ group, owners = [], accountId = "default", picked = [], disabled = false, onChange }) => {
  const { loading, error, people, retry } = useGroupPeople({ groupId: group.groupId, accountId });
  const [draft, setDraft] = useState({ id: "", label: "" });
  const [inputError, setInputError] = useState("");
  const view = describePeopleView({ loading, error, people, owners, trusted: group.trusted });
  const offeredIds = new Set(view.offered.map((person) => person.id));
  const typed = picked.filter((entry) => !offeredIds.has(String(entry.id))).map((entry) => ({ id: String(entry.id), name: entry.label || "" }));
  const rows = [...view.offered, ...typed];
  const addTyped = () => {
    const parsed = parsePersonInput({ id: draft.id, label: draft.label, owners });
    if (parsed.error) {
      setInputError(parsed.error);
      return;
    }
    setInputError("");
    if (!isPicked(picked, parsed.person.id)) onChange(togglePicked(picked, { id: parsed.person.id, name: parsed.person.label || "" }));
    setDraft({ id: "", label: "" });
  };
  return html`
    <div class="flex flex-col gap-2 min-w-0" data-people-picker=${view.state}>
      <p class="groups-subtitle">Who is heard</p>
      ${view.state === "failed"
        ? html`<${InlineErrorChip} error=${error} headline=${view.headline} onRetry=${retry} retryLabel="Load again" />`
        : html`<p class="text-sm text-fg-muted" role=${view.state === "loading" ? "status" : undefined}>${view.text}</p>`}
      ${rows.length
        ? html`<ul class="flex flex-col gap-2 min-w-0">
            ${rows.map((person) => {
              const ticked = isPicked(picked, person.id);
              return html`
                <li class="ac-surface-inset border border-border rounded-lg px-3 py-2 flex flex-wrap items-center gap-2 min-w-0" key=${person.id}>
                  <label class="flex items-center gap-2 min-w-0 flex-1 cursor-pointer min-h-[40px]">
                    <input
                      type="checkbox"
                      class="shrink-0"
                      checked=${ticked}
                      disabled=${disabled}
                      aria-label=${"Trust " + offeredName(person) + " (" + person.id + ")"}
                      onchange=${() => onChange(togglePicked(picked, person))}
                    />
                    <span class="min-w-0 flex flex-col">
                      <span class="text-sm text-bright break-words">${offeredName(person)}</span>
                      <code class="font-mono text-xs text-fg-muted break-all">${person.id}</code>
                    </span>
                  </label>
                  ${person.alreadyTrusted && !ticked ? html`<span class="text-xs text-fg-muted">Already trusted here</span>` : null}
                  <${PickedScope} person=${person} picked=${picked} disabled=${disabled} onChange=${onChange} />
                </li>
              `;
            })}
          </ul>`
        : null}
      <p class="text-sm text-fg-muted">
        ${picked.length
          ? picked.length + (picked.length === 1 ? " person" : " people") + " ticked. Conversation means the rule allows chat only, with no tools."
          : "Nobody ticked yet."}
      </p>
      <div class="flex flex-col gap-2 min-w-0">
        <p class="text-xs text-fg-muted">Someone missing from the list? Add them by their numeric Telegram user id.</p>
        <div class="flex flex-wrap items-center gap-2 min-w-0">
          <input
            class=${kFieldClass + " font-mono w-40 max-w-full"}
            inputmode="numeric"
            placeholder="Telegram user id"
            aria-label=${"Telegram user id to add to " + groupName(group)}
            value=${draft.id}
            disabled=${disabled}
            oninput=${(event) => setDraft({ ...draft, id: event.target.value })}
          />
          <input
            class=${kFieldClass + " flex-1 min-w-[8rem] max-w-full"}
            placeholder="Name (optional)"
            maxlength="120"
            aria-label="Name of the person to add"
            value=${draft.label}
            disabled=${disabled}
            oninput=${(event) => setDraft({ ...draft, label: event.target.value })}
          />
          <${ActionButton} tone="secondary" size="sm" disabled=${disabled} idleLabel="Add to the list" onClick=${addTyped} />
        </div>
        ${inputError ? html`<p class="text-sm text-tone-bad" role="alert">${inputError}</p>` : null}
      </div>
    </div>
  `;
};
