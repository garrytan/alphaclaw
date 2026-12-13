const { sanitizeLabel } = require("./sanitize-label");

// One structured, injection-safe audit line per rejected identifier at the API
// boundary (fix wave PR 1). Traversal shapes in agentId / channel / client /
// accountId used to be silently 400'd or, worse, reach path.join — now every
// rejection names the route, the field, the reason and the ACTOR (the agent
// bearer vs a human session) so an incidents review can see who probed what.
// The value is sanitized (control chars stripped, length-capped) and never a
// secret: only identifiers go through here.
const describeActor = (req) => {
  if (req?.alphaclawActor?.type) return req.alphaclawActor.type;
  if (req?.alphaclawIdentity) return "human";
  return "unknown";
};

const logRejectedInput = ({ req, field, reason, value }) => {
  const route = `${String(req?.method || "").toUpperCase()} ${String(req?.path || req?.url || "")}`;
  console.warn(
    `[input] rejected ${sanitizeLabel(route, { maxLength: 96 })} field=${field} reason=${reason} actor=${describeActor(req)} value=${JSON.stringify(
      sanitizeLabel(value, { maxLength: 80 }),
    )}`,
  );
};

// Restart boundary rejections must never log raw caller-supplied values (such
// as Idempotency-Key or reason text that could carry secrets): log field name,
// rejection code, value type, and server-derived actor only.
const logRejectedRestartInput = ({ req, field, code, reason, value }) => {
  const route = `${String(req?.method || "").toUpperCase()} ${String(req?.path || req?.url || "")}`;
  const effectiveCode = code || reason || "invalid_input";
  const typeSuffix =
    value === undefined
      ? ""
      : ` type=${value === null ? "null" : Array.isArray(value) ? "array" : typeof value}`;
  console.warn(
    `[input] rejected ${sanitizeLabel(route, { maxLength: 96 })} field=${sanitizeLabel(field, { maxLength: 48 })} code=${sanitizeLabel(effectiveCode, { maxLength: 48 })} actor=${describeActor(req)}${typeSuffix}`,
  );
};

module.exports = { logRejectedInput, logRejectedRestartInput, describeActor };
