// Telegram directory setup helpers (GHOME-DIRECTORY-289045 Stage 1 synthetic):
// 3-state deep-link paste parsing and RAM-only portable snapshot inspection.
// Strictly humans-only: AI agents are denied every route so Telegram directory
// metadata never enters agent consumption.
module.exports = {
  domain: "telegram-directory",
  title: "Telegram Directory",
  summary: "Human-admin-only Telegram deep-link parser and RAM-only directory snapshot preview",
  ops: [
    {
      id: "telegram-directory.parse-link",
      title: "Parse a Telegram private deep link into 3 explicit states (humans only)",
      method: "POST",
      path: "/api/telegram/directory/parse-link",
      tier: "denied",
      idempotent: true,
    },
    {
      id: "telegram-directory.snapshot-import",
      title: "Import a telegram-discovery.v1 snapshot into RAM for display only (humans only)",
      method: "POST",
      path: "/api/telegram/directory/snapshot",
      tier: "denied",
      idempotent: true,
    },
    {
      id: "telegram-directory.snapshot-list",
      title: "Read RAM-cached telegram-discovery.v1 snapshot entries (display only, humans only)",
      method: "GET",
      path: "/api/telegram/directory/snapshot",
      tier: "denied",
    },
    {
      id: "telegram-directory.snapshot-disconnect",
      title: "Disconnect and purge RAM-cached telegram-discovery.v1 snapshots (humans only)",
      method: "DELETE",
      path: "/api/telegram/directory/snapshot",
      tier: "denied",
      idempotent: true,
    },
  ],
};
