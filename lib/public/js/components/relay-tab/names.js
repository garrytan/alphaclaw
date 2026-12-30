import { h } from "preact";
import { useEffect, useState } from "preact/hooks";
import htm from "htm";
import { InlineErrorChip } from "../inline-error-chip.js";
import { useSavedSetting } from "../../hooks/use-saved-setting.js";
import { fetchRelayNames, saveRelayName } from "../../lib/api.js";

const html = htm.bind(h);

// Display names of relay connections. The owner names a connection here (the
// box operator with `alphaclaw relay name`), and AlphaClaw shows that name in
// its messages and on this page; the relay itself keeps the id, which stays
// visible beside the name. A connection without a name shows its Capy thread
// code, else "Unnamed". While the names have not loaded, only ids are shown:
// unknown is not unnamed.
const kMaxNameChars = 80;
const kNamesCacheKey = "/api/relay/names";
const kThreadCode = /^[A-Z][A-Z0-9]{1,15}-[0-9]{1,9}$/;
const kReleasedSuffix = /#released-[^#]*$/;

const keyOf = (id) => String(id || "").replace(kReleasedSuffix, "").toLowerCase();

// names: { id: name }, or null while unknown. bindings give thread codes;
// boxAgent is this box's own agent, which keeps its relay name.
export const buildRelayNames = ({ names = null, bindings = [], boxAgent = null } = {}) => {
  const codes = new Map(bindings.filter((row) => kThreadCode.test(row.threadCode || "")).map((row) => [keyOf(row.agent), row.threadCode]));
  const nameOf = (id) => (names && Object.hasOwn(names, keyOf(id)) ? names[keyOf(id)] : null);
  const titleOf = (id) => {
    if (!names || !id || keyOf(id) === keyOf(boxAgent)) return null;
    return nameOf(id) || codes.get(keyOf(id)) || "Unnamed";
  };
  return {
    known: Boolean(names),
    nameOf,
    titleOf,
    canName: (id) => Boolean(names && id) && keyOf(id) !== keyOf(boxAgent),
    // One line of text, for places that take no markup.
    textOf: (id) => (titleOf(id) ? titleOf(id) + " (@" + id + ")" : "@" + id),
  };
};

export const kUnknownRelayNames = { ...buildRelayNames(), editing: null };

export const useRelayNames = ({ bindings, boxAgent, ready }) => {
  const setting = useSavedSetting({
    cacheKey: kNamesCacheKey,
    load: fetchRelayNames,
    select: (data) => data?.names || null,
    selectSaved: (response) => response?.names || undefined,
    // Only the changed name is sent, so a name set elsewhere stays.
    save: (_next, { context }) => saveRelayName(context.id, context.name),
    label: "relay names",
  });
  const [editing, setEditing] = useState(null);
  const unknown = !setting.value;
  useEffect(() => {
    if (ready && unknown) setting.reload();
  }, [ready, unknown]);
  return {
    ...buildRelayNames({ names: setting.value || null, bindings, boxAgent }),
    loadError: unknown ? setting.loadError : null,
    refresh: setting.reload,
    editing,
    edit: (place, id) => {
      setting.clearSaveError();
      setEditing({ place, id, draft: buildRelayNames({ names: setting.value }).nameOf(id) || "" });
    },
    cancel: () => setEditing(null),
    setDraft: (draft) => setEditing((current) => (current ? { ...current, draft } : current)),
    saving: setting.saving,
    saveError: setting.saveError,
    save: async () => {
      const { id, draft } = editing;
      const name = draft.trim();
      const result = await setting.commit(
        (names) => {
          const next = { ...names };
          if (name) next[keyOf(id)] = name;
          else delete next[keyOf(id)];
          return next;
        },
        { context: { id: keyOf(id), name } },
      );
      if (result.ok) setEditing(null);
    },
  };
};

export const RelayName = ({ names = kUnknownRelayNames, id }) => {
  const title = names.titleOf(id);
  return title
    ? html`<span class="relay-name" title=${"@" + id}><span class="relay-name-title">${title}</span> <span class="relay-name-id">@${id}</span></span>`
    : html`<span class="relay-handle">@${id}</span>`;
};

const isEditing = (names, place, id) => names.editing?.place === place && names.editing.id === id;

export const RelayNameButton = ({ names = kUnknownRelayNames, place, id }) =>
  names.canName(id) && !isEditing(names, place, id)
    ? html`<button type="button" class="relay-row-action" aria-label=${(names.nameOf(id) ? "Rename @" : "Name @") + id} onclick=${() => names.edit(place, id)}>
        ${names.nameOf(id) ? "Rename" : "Name"}
      </button>`
    : null;

const focusOnMount = (element) => element?.focus?.();

export const RelayNameForm = ({ names = kUnknownRelayNames, place, id }) => {
  if (!isEditing(names, place, id)) return null;
  return html`
    <form
      class="relay-name-form"
      onsubmit=${(event) => {
        event.preventDefault();
        if (!names.saving) names.save();
      }}
      onkeydown=${(event) => {
        if (event.key === "Escape" && !names.saving) names.cancel();
      }}
    >
      <input
        ref=${focusOnMount}
        class="relay-name-input bg-field border rounded-lg px-2 py-1 text-sm"
        aria-label=${"Display name of @" + id}
        placeholder="Who is this?"
        maxlength=${kMaxNameChars}
        value=${names.editing.draft}
        disabled=${names.saving}
        oninput=${(event) => names.setDraft(event.target.value)}
      />
      <button type="submit" class="relay-row-action" disabled=${names.saving}>${names.saving ? "Saving…" : "Save"}</button>
      <button type="button" class="relay-row-action" disabled=${names.saving} onclick=${names.cancel}>Cancel</button>
      ${names.saveError ? html`<${InlineErrorChip} headline="The name was not saved." error=${names.saveError.error} />` : null}
    </form>
  `;
};
