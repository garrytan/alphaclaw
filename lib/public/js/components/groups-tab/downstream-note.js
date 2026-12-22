import { h } from "preact";
import htm from "htm";
import { Badge } from "../badge.js";
import { describeDownstream } from "./people-model.js";

const html = htm.bind(h);

// What the host's own access policy was told about this group, in visible
// text on the row (TG-28393 v3). A host that was not told is a warning with
// the server's own next step shown in full.
export const DownstreamNote = ({ group }) => {
  const view = describeDownstream(group?.downstream, { trusted: group?.trusted });
  if (!view) return null;
  if (view.state === "granted") {
    return html`
      <p class="text-sm min-w-0 break-words" data-downstream="granted">
        ${view.text}
        ${view.people.map(
          (person, index) => html`${index ? "," : ""}${" "}${person.name ? person.name + " " : ""}<code class="font-mono break-all">${person.id}</code>`,
        )}${view.people.length ? "." : ""}
      </p>
    `;
  }
  return html`
    <div class="flex flex-col gap-1 items-start min-w-0" data-downstream="not_connected" role="status">
      <${Badge} tone="warn">${view.label}</${Badge}>
      <p class="text-sm text-tone-warn break-words">${view.text}</p>
    </div>
  `;
};
