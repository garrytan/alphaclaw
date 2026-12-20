import { describe, expect, it } from "vitest";
import {
  describeDownstream,
  describePeopleView,
  isPicked,
  mergePickedIntoTrusted,
  offeredName,
  offeredPeople,
  pickedKey,
  setPickedScope,
  togglePicked,
} from "../../lib/public/js/components/groups-tab/people-model.js";
import { buildPolicyBody } from "../../lib/public/js/components/groups-tab/model.js";

// TG-28393 v3: pick trusted people by name, approve once, and say what the
// host was told. Every id and name is fake.
const kOwner = "10001";
const kPeople = [
  { id: kOwner, name: "Olive Owner", verified: true, role: "creator", isOwner: true },
  { id: "30002", name: "Blake Example", verified: true, role: "member", isOwner: false },
  { id: "20001", name: "Avery Example", verified: true, role: "administrator", isOwner: false },
];
const kGroup = { groupId: "-1009999000001", title: "Synthetic Launch Forum", mode: "waiting", trusted: [] };

describe("offeredPeople", () => {
  it("offers people by name with their full id, sorted, and never the owner", () => {
    expect(offeredPeople({ people: kPeople, owners: [kOwner] })).toEqual([
      { id: "20001", name: "Avery Example", alreadyTrusted: false },
      { id: "30002", name: "Blake Example", alreadyTrusted: false },
    ]);
  });

  it("drops an owner the server did not flag, a bot, a repeated id and anything that is not a user id", () => {
    const people = [
      { id: kOwner, name: "Olive Owner" },
      { id: "100000", name: "Synthetic bot", isBot: true },
      { id: "100001", name: "Another bot", is_bot: true },
      { id: "20001", name: "Avery Example" },
      { id: "20001", name: "Avery Again" },
      { id: "@avery", name: "A username" },
      { id: "", name: "Nobody" },
      null,
    ];
    expect(offeredPeople({ people, owners: [kOwner] }).map((person) => person.id)).toEqual(["20001"]);
    expect(offeredPeople({ people: null })).toEqual([]);
  });

  it("marks who is trusted already and names a person without a name by their full id", () => {
    const offered = offeredPeople({ people: [{ id: "123456789012", name: "123456789012" }, { id: "30002", name: "Blake Example" }], trusted: [{ id: "30002", scope: "actions" }] });
    expect(offered.find((person) => person.id === "30002").alreadyTrusted).toBe(true);
    expect(offeredName(offered.find((person) => person.id === "123456789012"))).toBe("Telegram user 123456789012");
  });
});

describe("picking", () => {
  it("ticks a person for conversation by default and unticks them again", () => {
    const one = togglePicked([], { id: "20001", name: "Avery Example" });
    expect(one).toEqual([{ id: "20001", scope: "conversation", label: "Avery Example" }]);
    const two = togglePicked(one, { id: "30002", name: "Blake Example" });
    expect(isPicked(two, "30002")).toBe(true);
    expect(togglePicked(two, { id: "20001" })).toEqual([{ id: "30002", scope: "conversation", label: "Blake Example" }]);
  });

  it("keeps the Actions / Conversation choice per person", () => {
    const picked = togglePicked(togglePicked([], { id: "20001", name: "Avery Example" }), { id: "30002", name: "Blake Example" });
    const changed = setPickedScope(picked, "30002", "actions");
    expect(changed.map((person) => person.scope)).toEqual(["conversation", "actions"]);
    expect(setPickedScope(changed, "30002", "anything else")[1].scope).toBe("conversation");
    expect(pickedKey(changed)).not.toBe(pickedKey(picked));
  });

  it("puts both ticked people and the group into one policy body", () => {
    const picked = togglePicked(togglePicked([], { id: "30002", name: "Blake Example" }), { id: "20001", name: "Avery Example" });
    const body = buildPolicyBody({ group: kGroup, mode: "trusted", trusted: mergePickedIntoTrusted(kGroup.trusted, picked) });
    expect(body).toEqual({
      mode: "trusted",
      title: "Synthetic Launch Forum",
      trusted: [
        { id: "20001", scope: "conversation", label: "Avery Example" },
        { id: "30002", scope: "conversation", label: "Blake Example" },
      ],
    });
  });

  it("keeps people who are trusted already and lets a tick replace their entry", () => {
    const trusted = [{ id: "50005", scope: "actions", label: "Devon Example" }, { id: "20001", scope: "actions" }];
    expect(mergePickedIntoTrusted(trusted, [{ id: "20001", scope: "conversation", label: "Avery Example" }])).toEqual([
      { id: "20001", scope: "conversation", label: "Avery Example" },
      { id: "50005", scope: "actions", label: "Devon Example" },
    ]);
    expect(mergePickedIntoTrusted(trusted, [])).toHaveLength(2);
  });
});

describe("describePeopleView", () => {
  it("is loading until the list arrives", () => {
    expect(describePeopleView({ loading: true }).state).toBe("loading");
    expect(describePeopleView({ loading: false, people: null }).state).toBe("loading");
  });

  it("says plainly when nobody is offered and points at the manual entry", () => {
    const view = describePeopleView({ people: [kPeople[0]], owners: [kOwner] });
    expect(view.state).toBe("empty");
    expect(view.text).toBe("Telegram offered nobody to pick for this group. Add someone by their Telegram user id below.");
  });

  it("never shows a failed request as an empty list", () => {
    const view = describePeopleView({ error: new Error("Telegram did not answer"), people: [] });
    expect(view.state).toBe("failed");
    expect(view.headline).toMatch(/Could not load the people in this group/);
    expect(view.headline).toMatch(/Telegram user id below/);
    expect(JSON.stringify(view)).not.toMatch(/offered nobody/);
  });

  it("is ready with the offered people", () => {
    const view = describePeopleView({ people: kPeople, owners: [kOwner] });
    expect(view.state).toBe("ready");
    expect(view.offered.map((person) => person.name)).toEqual(["Avery Example", "Blake Example"]);
  });
});

describe("describeDownstream", () => {
  it("says the host was told and names the people with full ids for chat only", () => {
    const view = describeDownstream(
      { state: "granted", authorized: true, scope: "chat-only", people: ["20001", "30002"] },
      { trusted: [{ id: "20001", scope: "conversation", label: "Avery Example" }, { id: "30002", scope: "conversation" }] },
    );
    expect(view).toMatchObject({ state: "granted", tone: "ok", text: "The host was told. The rule allows these people to be heard here for chat only:" });
    expect(view.people).toEqual([{ id: "20001", name: "Avery Example" }, { id: "30002", name: "" }]);
  });

  it("only says the host was told when the grant lists nobody", () => {
    expect(describeDownstream({ state: "granted", scope: "chat-only", people: [] }).text).toBe("The host was told about this group.");
  });

  it("warns with a self-standing label and the server's human step, and never says anyone is heard", () => {
    const humanStep = "No host consent hook is connected; approve this group in your host's access policy before these people can talk to the bot.";
    const view = describeDownstream({ state: "not_connected", authorized: false, humanStep });
    expect(view).toMatchObject({ state: "not_connected", tone: "warn", label: "Host not told: do the step below", text: humanStep, people: [] });
    expect(view.label + " " + describeDownstream({ state: "not_connected" }).text).not.toMatch(/heard/i);
  });

  it("shows nothing for a missing or unknown state", () => {
    expect(describeDownstream(null)).toBe(null);
    expect(describeDownstream(undefined)).toBe(null);
    expect(describeDownstream({ state: "something_new" })).toBe(null);
  });
});
