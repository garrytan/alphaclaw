const crypto = require("crypto");
const { codeSpan } = require("./code-span");

// Tells the owner when one of OpenClaw's secret stores (openclaw-secrets.js)
// has been unreadable for ten minutes, and once more when it can be read
// again. Until then the brain archive saves nothing, and only the Relay page
// says so.
//
//   timer (60 s) -> stores unreadable for 10 min that no open alert names
//                -> one notice for all of them -> kept in bridge.db
//                -> every store of an alert readable -> one recovery notice
//
// The alert and its id are kept, so a restart neither repeats the notice nor
// loses the recovery. A notice names files and agents, never a key or value.
const kTickMs = 60 * 1000;
const kAlertAfterMs = 10 * 60 * 1000;
const kMaxListed = 5;
const kMetaKey = "secret_store_alerts";
const kAgentDatabasePattern = /^agents\/([^/]+)\/agent\/openclaw-agent\.sqlite$/;
const kAgentFilePattern = /^agents\/([^/]+)\/agent\/(?:auth-profiles|models)\.json$/;

const kRestore = "If it is damaged, stop OpenClaw and restore it from a backup";
const describeStore = (store) => {
  const agent = (store.match(kAgentDatabasePattern) || store.match(kAgentFilePattern))?.[1];
  if (agent) return "agent " + codeSpan(agent) + " (" + codeSpan(store) + ")";
  if (store === "state/openclaw.sqlite") return "OpenClaw's main database (" + codeSpan(store) + ")";
  if (store === "openclaw.json") return "OpenClaw's settings (" + codeSpan(store) + ")";
  if (store === "client/credentials.sqlite") return "this box's device keys (" + codeSpan(store) + ")";
  return codeSpan(store);
};
const describeFix = ({ store, reason }) => {
  if (reason === "busy") return "Another process keeps it locked. Stop that process, or restart OpenClaw.";
  if (reason === "unsupported") return "Its layout is not one this AlphaClaw version knows. Run " + codeSpan("openclaw doctor --fix") + ".";
  const access = "Check its owner and permissions. ";
  if (store.endsWith("auth-profiles.json")) return access + "If it is damaged, restore it from a backup, or move it away if the agent's keys are already in OpenClaw's database.";
  if (store.endsWith("models.json")) return access + "If it is damaged, move it away; OpenClaw writes it again.";
  if (/\.json5?$/.test(store)) return access + "If it was edited by hand, make it plain JSON again, without comments.";
  if (store.endsWith("openclaw-agent.sqlite")) return access + kRestore + ". If the agent is no longer needed, revoke its keys first, then move the file away.";
  if (store.endsWith(".sqlite")) return access + kRestore + ".";
  return access.trim();
};

const createSecretStoreAlerts = ({
  getStore,
  unreadableStores,
  notify = () => {},
  isArchiveWaiting = () => false,
  resolveSetupUrl = () => "",
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  logger = console,
}) => {
  const state = { timer: null, running: false };

  const readAlerts = (store) => {
    try {
      const alerts = JSON.parse(store.getMeta(kMetaKey) || "[]");
      return Array.isArray(alerts) ? alerts.filter((alert) => alert?.id && Array.isArray(alert.stores)) : [];
    } catch {
      return [];
    }
  };
  const headline = (text) => {
    const url = String(resolveSetupUrl() || "").replace(/\/+$/, "");
    return "🐺 *AlphaClaw Watchdog*\n" + text + (url ? " - [View logs](" + url + "/#/watchdog)" : "");
  };
  const send = async (text, opts) => {
    try {
      const result = await notify(text, opts);
      return result?.ok !== false || result?.skipped === true;
    } catch {
      return false;
    }
  };

  const alertText = (entries) => {
    const lines = entries.slice(0, kMaxListed).map((entry) => "- " + describeStore(entry.store) + ": " + describeFix(entry));
    if (entries.length > kMaxListed) lines.push("- and " + (entries.length - kMaxListed) + " more, listed in the Relay status.");
    return (
      headline("🔴 AlphaClaw can't read " + (entries.length === 1 ? "one" : entries.length) + " of OpenClaw's secret stores") + "\n" +
      lines.join("\n") + "\n" +
      "Relay replies still go out, but a secret added since the last read is not masked." +
      (isArchiveWaiting() ? " No relay conversation is saved to the brain until this is fixed." : "")
    );
  };
  const recoveryText = (stores) =>
    headline("🟢 AlphaClaw can read OpenClaw's secret stores again") + "\n" +
    stores.slice(0, kMaxListed).map((store) => "- " + describeStore(store)).join("\n") +
    (stores.length > kMaxListed ? "\n- and " + (stores.length - kMaxListed) + " more" : "");

  const tick = async () => {
    const store = getStore();
    if (!store) return;
    const unreadable = unreadableStores();
    const broken = new Set(unreadable.map((entry) => entry.store));
    let alerts = readAlerts(store);
    const save = () => getStore() === store && store.setMeta(kMetaKey, JSON.stringify(alerts));

    const named = new Set(alerts.flatMap((alert) => alert.stores));
    const due = unreadable.filter((entry) => !named.has(entry.store) && now() - Date.parse(entry.since) >= kAlertAfterMs);
    if (due.length) {
      const stores = due.map((entry) => entry.store).sort();
      const episode = JSON.stringify([stores, due.map((entry) => entry.since).sort()[0]]);
      const id = "relay-secret-stores-" + crypto.createHash("sha256").update(episode).digest("hex").slice(0, 16);
      alerts.push({ id, stores, text: alertText(due), sent: false });
      save();
    }
    for (const alert of [...alerts]) {
      if (!alert.sent) {
        alert.sent = await send(alert.text, { eventType: "relay", id: alert.id });
        if (!alert.sent) continue;
        delete alert.text;
        save();
      }
      if (alert.stores.some((name) => broken.has(name))) continue;
      if (!(await send(recoveryText(alert.stores), { eventType: "relay", id: alert.id + "-ok", verbose: true }))) continue;
      alerts = alerts.filter((entry) => entry !== alert);
      save();
    }
  };

  const schedule = () => {
    if (!state.running) return;
    state.timer = setTimer(async () => {
      state.timer = null;
      try {
        await tick();
      } catch (error) {
        logger.warn("[relay] secret store alert failed: " + String(error?.message || error));
      }
      schedule();
    }, kTickMs);
    state.timer?.unref?.();
  };
  const start = () => {
    if (state.running) return;
    state.running = true;
    schedule();
  };
  const stop = () => {
    state.running = false;
    if (state.timer) clearTimer(state.timer);
    state.timer = null;
  };

  return { start, stop, _internal: { tick } };
};

module.exports = { createSecretStoreAlerts, describeStore, describeFix, kAlertAfterMs };
