// Required plugins (ALPHACLAW_REQUIRED_PLUGINS; required-plugins-guard.js):
// the agent may read whether the gateway is held and why, so it can repair
// the plugin's files or config entry. Retry and Run without it are a
// person's decision: denied to the agent actor, and the routes refuse it too.
module.exports = {
  domain: "required-plugins",
  title: "Required plugins",
  summary: "Whether the gateway is held because a required plugin is not loaded (status readable; Retry and override are humans-only)",
  ops: [
    {
      id: "required-plugins.status",
      title: "Required plugins status and any hold",
      method: "GET",
      path: "/api/required-plugins/status",
      tier: "safe",
      notes:
        "state is off, pending, verified, unverified, held or overridden. While held, every gateway launch, restart and repair is refused with code required_plugins_hold: repair the plugin, then ask a human to press Retry.",
    },
    {
      id: "required-plugins.retry",
      title: "Retry the held gateway (humans only)",
      method: "POST",
      path: "/api/required-plugins/retry",
      tier: "denied",
    },
    {
      id: "required-plugins.override",
      title: "Run without the required plugins until the next restart (humans only)",
      method: "POST",
      path: "/api/required-plugins/override",
      tier: "denied",
    },
  ],
};
