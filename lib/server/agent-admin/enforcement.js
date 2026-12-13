const { findOp, resolveTier } = require("../admin-manifest");
const { applyOpRedaction, sanitizeAgentErrorBody, summarizeParams } = require("./redact");
const { attachEnforcementGrant } = require("./grant");
const { classifyApiRequest, describeApiRouteMiss } = require("../api-route-miss");
const {
  kConfirmHeader,
  kRequestContextHeader,
  kMaxRequestContextLength,
} = require("./constants");

// Tier enforcement + response redaction + audit for the AGENT actor only.
// Human cookie sessions never enter this code path, so flag-on changes
// nothing for the web UI. Mounted on /api immediately after requireAuth.
const createAgentAdminEnforcement = ({
  resolveRequestActor,
  insertWatchdogEvent = null,
  confirmService = null,
  notifyAdmins = null,
}) => {
  const audit = ({ req, op, tier, phase, status, httpStatus, extra = {} }) => {
    try {
      insertWatchdogEvent?.({
        eventType: "agent_admin",
        source: "agent-admin",
        status,
        details: {
          op: op?.id || null,
          method: req.method,
          path: req.baseUrl + req.path,
          tier: tier || null,
          phase,
          actor: "agent",
          ...(httpStatus ? { httpStatus } : {}),
          ...(req.headers?.[kRequestContextHeader]
            ? {
                requestContext: String(req.headers[kRequestContextHeader]).slice(
                  0,
                  kMaxRequestContextLength,
                ),
              }
            : {}),
          paramsSummary: summarizeParams(req.body),
          ...extra,
        },
      });
    } catch {
      // Audit failures never block the mutation; the insert helper logs.
    }
  };

  const deny = ({ req, res, op, tier, status, body }) => {
    audit({
      req,
      op,
      tier,
      phase: "denied",
      status: "warning",
      httpStatus: status,
      extra: { code: body.code },
    });
    return res.status(status).json(body);
  };

  // Outcome capture hooks res "finish"/"close" — not a res.json wrap — so
  // send/204/streams/thrown handlers/reset connections all record (A26).
  const attachOutcomeAudit = ({ req, res, op, tier }) => {
    let recorded = false;
    const record = (closedEarly) => {
      if (recorded) return;
      recorded = true;
      audit({
        req,
        op,
        tier,
        phase: "outcome",
        status: res.statusCode < 400 ? "info" : "failed",
        httpStatus: res.statusCode,
        ...(closedEarly ? { extra: { connectionClosedEarly: true } } : {}),
      });
    };
    res.once("finish", () => record(false));
    res.once("close", () => record(true));
  };

  // Agent-visible error hygiene: route handlers pass raw err.message through
  // (`error: err.message`) for the dashboard's benefit; for the agent actor a
  // 5xx message may carry command lines or absolute paths from execSync, and
  // any error string may carry a token-shaped substring. sanitizeAgentErrorBody
  // keeps `code`/`hint` intact (the agent's decision inputs) and generalizes
  // the free-text `error` on 5xx.
  const attachRedaction = ({ res, op }) => {
    if (op.streaming) return; // SSE writes via res.write; never wrap
    const originalJson = res.json.bind(res);
    res.json = (body) =>
      originalJson(sanitizeAgentErrorBody(applyOpRedaction(op, body), res.statusCode));
  };

  // The grant is what lets `requireAdmin` admit the agent actor: it says the
  // manifest tier (and the confirm gate, for dangerous ops) already passed for
  // exactly this method/path/query/body. Attached ONLY on the paths below that
  // reach next(); every deny/428 path leaves the request grant-less (F067).
  const grant = ({ req, op, tier, confirmId = null }) =>
    attachEnforcementGrant({ req, op, tier, confirmId });

  return (req, res, next) => {
    const actor = resolveRequestActor(req);
    if (!actor || actor.type !== "agent") return next();

    const fullPath = req.baseUrl + req.path; // Express trims the mount (A19)
    const op = findOp(req.method, fullPath);

    // Deny-by-default across the WHOLE /api surface, GETs included: an
    // unmatched path would otherwise fall through to the gateway catch-all
    // proxy, which trusts proxied requests in trusted-proxy mode (A20).
    // Nothing outside the manifest is ever served; the status says why. A
    // path no route serves is 404 (405 for a routed path under another
    // method), so a guessed path never reads as a permissions problem. A
    // real route outside the manifest, and the gateway's own /api space,
    // stay 403.
    if (!op) {
      const verdict = classifyApiRequest(req);
      const miss = describeApiRouteMiss(verdict);
      if (miss) {
        if (miss.allow) res.set("Allow", miss.allow);
        return deny({ req, res, op: null, tier: null, status: miss.status, body: miss.body });
      }
      return deny({
        req,
        res,
        op: null,
        tier: null,
        status: 403,
        body: {
          ok: false,
          error: "Operation not in the admin manifest",
          code: "op_not_in_manifest",
          hint:
            verdict.kind === "gateway"
              ? "Not an AlphaClaw route: this path is forwarded to the OpenClaw gateway, which the agent cannot call through this API. Run `alphaclaw admin manifest` for the operation catalog."
              : "Run `alphaclaw admin manifest` for the operation catalog — your skill copy may be stale.",
        },
      });
    }

    const tier = resolveTier(op, req);

    if (tier === "denied") {
      const customBody = typeof op.denyResponse === "function" ? op.denyResponse(req) : null;
      if (customBody && typeof customBody === "object") {
        if (customBody.type && Number.isInteger(customBody.status)) {
          res.type("application/problem+json");
        }
        return deny({
          req,
          res,
          op,
          tier,
          status: Number(customBody.status) || 403,
          body: customBody,
        });
      }
      return deny({
        req,
        res,
        op,
        tier,
        status: 403,
        body: {
          ok: false,
          error: `Operation ${op.id} is not available to the agent`,
          code: "denied",
          ...(op.hint ? { hint: op.hint } : {}),
        },
      });
    }

    if (tier === "dangerous") {
      if (!confirmService) {
        return deny({
          req,
          res,
          op,
          tier,
          status: 403,
          body: {
            ok: false,
            error: `Operation ${op.id} requires operator confirmation`,
            code: "dangerous_op_requires_confirmation",
            hint: "This operation is dashboard-only until the confirm flow ships; ask an operator to run it in the Setup UI.",
          },
        });
      }
      const confirmCode = req.headers?.[kConfirmHeader];
      const outcome = confirmService.gate({ req, op, confirmCode });
      if (!outcome.ok) {
        audit({
          req,
          op,
          tier,
          phase: outcome.phase || "denied",
          status: "warning",
          httpStatus: outcome.status,
          extra: {
            code: outcome.body?.code,
            ...(outcome.confirmId ? { confirmId: outcome.confirmId } : {}),
          },
        });
        if (outcome.retryAfterSec) {
          res.set("Retry-After", String(outcome.retryAfterSec));
        }
        return res.status(outcome.status).json(outcome.body);
      }
      audit({
        req,
        op,
        tier,
        phase: "intent",
        status: "info",
        extra: { confirmId: outcome.confirmId },
      });
      attachOutcomeAudit({ req, res, op, tier });
      attachRedaction({ res, op });
      grant({ req, op, tier, confirmId: outcome.confirmId });
      if (typeof notifyAdmins === "function") {
        res.once("finish", () => {
          if (res.statusCode < 400) {
            notifyAdmins({ op, req, res, tier });
          }
        });
      }
      return next();
    }

    if (tier === "restart") {
      // Durable INTENT row before the handler runs: restart-tier ops can
      // kill the process before "finish" ever fires (A9/A26).
      audit({ req, op, tier, phase: "intent", status: "info" });
      attachOutcomeAudit({ req, res, op, tier });
      attachRedaction({ res, op });
      grant({ req, op, tier });
      if (typeof notifyAdmins === "function") {
        res.once("finish", () => {
          if (res.statusCode < 400) {
            notifyAdmins({ op, req, res, tier });
          }
        });
      }
      return next();
    }

    // safe + write tiers: audit outcomes for mutations, redact reads too.
    if (req.method !== "GET") {
      attachOutcomeAudit({ req, res, op, tier });
    }
    attachRedaction({ res, op });
    grant({ req, op, tier });
    return next();
  };
};

module.exports = { createAgentAdminEnforcement, kRequestContextHeader, kConfirmHeader };
