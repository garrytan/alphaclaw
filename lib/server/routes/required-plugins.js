// Required plugins (required-plugins-guard.js): status for everyone signed
// in, and the two actions only a person may take while the gateway is held.
const kPersonOnly = Object.freeze({
  ok: false,
  code: "required_plugins_person_only",
  error: "Only a person signed in to the setup page can do this.",
  fix: "Repair the plugin's files or its openclaw.json entry; AlphaClaw retries by itself when they change.",
  recovery: "Ask a human to press Retry (or Run without it) on the Health page. Do not retry this call.",
  sideEffects: "none",
  doc: "docs/designs/required-plugins.md#hold",
});

const registerRequiredPluginsRoutes = ({ app, requireAuth, requireAdmin, requiredPluginsGuard }) => {
  if (!requiredPluginsGuard) return;
  const humansOnly = (req, res, next) => {
    if (req.alphaclawActor?.type === "agent") return res.status(403).json(kPersonOnly);
    return next();
  };
  app.get("/api/required-plugins/status", requireAuth, (req, res) => {
    res.json({ ok: true, ...requiredPluginsGuard.getStatus() });
  });
  const action = (run) => async (req, res) => {
    try {
      const result = await run();
      res.status(result.ok || result.notHeld ? 200 : 409).json({ ...result, status: requiredPluginsGuard.getStatus() });
    } catch (err) {
      res.status(500).json({ ok: false, error: String(err?.message || err).slice(0, 300) });
    }
  };
  app.post("/api/required-plugins/retry", requireAuth, requireAdmin, humansOnly, action(() => requiredPluginsGuard.retry()));
  app.post("/api/required-plugins/override", requireAuth, requireAdmin, humansOnly, action(() => requiredPluginsGuard.override()));
};

module.exports = { registerRequiredPluginsRoutes, kPersonOnly };
