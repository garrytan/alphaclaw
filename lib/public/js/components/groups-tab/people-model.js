// Pure rules for picking trusted people by name (TG-28393 v3) and for the
// line that says what the host was told. No DOM, no fetch.
const kUserIdPattern = /^\d{1,20}$/;
const kMaxLabelChars = 120;

const cleanName = (value) =>
  String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .trim()
    .slice(0, kMaxLabelChars);

// The people the picker may offer: never an owner, never a bot, and only
// ids Telegram would accept. Sorted by name so the list is stable.
export const offeredPeople = ({ people = [], owners = [], trusted = [] } = {}) => {
  const ownerIds = new Set((owners || []).map(String));
  const trustedIds = new Set((trusted || []).map((person) => String(person.id)));
  const seen = new Set();
  const offered = [];
  for (const person of Array.isArray(people) ? people : []) {
    const id = String(person?.id ?? "").trim();
    if (!kUserIdPattern.test(id) || seen.has(id)) continue;
    if (ownerIds.has(id) || person?.isOwner === true || person?.isBot === true || person?.is_bot === true) continue;
    seen.add(id);
    const name = cleanName(person?.name);
    offered.push({ id, name: name && name !== id ? name : "", alreadyTrusted: trustedIds.has(id) });
  }
  return offered.sort((a, b) => (a.name || a.id).localeCompare(b.name || b.id) || a.id.localeCompare(b.id));
};

export const offeredName = (person) => String(person?.name || "").trim() || "Telegram user " + String(person?.id ?? "");

export const isPicked = (picked = [], id) => (picked || []).some((entry) => String(entry.id) === String(id));

// Ticking adds the person for conversation (chat only); ticking again
// takes them out.
export const togglePicked = (picked = [], person) => {
  const id = String(person?.id ?? "");
  if (isPicked(picked, id)) return (picked || []).filter((entry) => String(entry.id) !== id);
  const label = cleanName(person?.name ?? person?.label);
  return [...(picked || []), { id, scope: "conversation", ...(label ? { label } : {}) }];
};

export const setPickedScope = (picked = [], id, scope) =>
  (picked || []).map((entry) => (String(entry.id) === String(id) ? { ...entry, scope: scope === "actions" ? "actions" : "conversation" } : entry));

// The trusted list one save carries: who is trusted already, plus everyone
// ticked. A ticked person replaces their earlier entry.
export const mergePickedIntoTrusted = (trusted = [], picked = []) => {
  const pickedIds = new Set((picked || []).map((entry) => String(entry.id)));
  const kept = (trusted || []).filter((entry) => !pickedIds.has(String(entry.id)));
  return [...kept, ...(picked || [])]
    .map((entry) => ({
      id: String(entry.id),
      scope: entry.scope === "actions" ? "actions" : "conversation",
      ...(entry.label ? { label: entry.label } : {}),
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
};

export const pickedKey = (picked = []) => (picked || []).map((entry) => entry.id + ":" + entry.scope).sort().join(",");

// What the picker shows: a failed request is never an empty list.
export const describePeopleView = ({ loading = false, error = null, people = null, owners = [], trusted = [] } = {}) => {
  if (error) {
    return {
      state: "failed",
      offered: [],
      headline: "Could not load the people in this group. You can still add someone by their Telegram user id below.",
    };
  }
  if (loading || !Array.isArray(people)) return { state: "loading", offered: [], text: "Loading the people in this group…" };
  const offered = offeredPeople({ people, owners, trusted });
  if (!offered.length) {
    return {
      state: "empty",
      offered,
      text: "Telegram offered nobody to pick for this group. Add someone by their Telegram user id below.",
    };
  }
  return { state: "ready", offered, text: "Tick the people your agent should hear in this group." };
};

const listPeople = (ids = [], trusted = []) => {
  const labels = new Map((trusted || []).map((person) => [String(person.id), cleanName(person.label)]));
  return ids.map((id) => ({ id: String(id), name: labels.get(String(id)) || "" }));
};

// What the server said about the host's own access policy, the layer after
// AlphaClaw and OpenClaw. "granted" says the host was told; "not_connected"
// never says anyone is heard.
export const describeDownstream = (downstream, { trusted = [] } = {}) => {
  if (!downstream || typeof downstream !== "object") return null;
  if (downstream.state === "granted") {
    const people = listPeople(Array.isArray(downstream.people) ? downstream.people : [], trusted);
    return {
      state: "granted",
      tone: "ok",
      people,
      text: people.length
        ? "The host was told. The rule allows these people to be heard here for chat only:"
        : "The host was told about this group.",
    };
  }
  if (downstream.state === "not_connected") {
    return {
      state: "not_connected",
      tone: "warn",
      people: [],
      label: "Host not told: do the step below",
      text: String(downstream.humanStep || "").trim() || "No host is connected to AlphaClaw, so the host's own access policy was not told about this group.",
    };
  }
  return null;
};
