const { sanitizeLabel } = require("../../utils/sanitize-label");

// Every sign-in to the page: when, from which address, with which browser and
// how it ended. Never a password, code, cookie, token or email.
//
// A sign-in and a sign-out always get their own row. An attempt that did not
// get in repeats the row of the same address, browser and result while that is
// under an hour old, and past kFailureWritesPerMinute it is not written, so a
// flood can neither fill the disk nor push the real sign-ins out of the list.
const kSignInResults = Object.freeze(["signed_in", "signed_out", "failed", "rate_limited", "refused", "blocked"]);
const kKeptResults = new Set(["signed_in", "signed_out"]);
const kRetentionMs = 180 * 24 * 60 * 60 * 1000;
const kRepeatWindowMs = 60 * 60 * 1000;
const kMaxKeptRows = 5000;
const kMaxFailureRows = 2000;
const kFailureWritesPerMinute = 60;
const kMaxListed = 200;
const kMaxBrowserLength = 256;

const createSignInsStore = ({ getDb, now = Date.now, logger = console }) => {
  let failureWindow = { startedAt: 0, writes: 0, dropped: 0 };

  const admitFailure = (at) => {
    if (at - failureWindow.startedAt >= 60_000) {
      if (failureWindow.dropped) logger.warn(`[auth] sign-in list left out ${failureWindow.dropped} failed attempts in one minute`);
      failureWindow = { startedAt: at, writes: 0, dropped: 0 };
    }
    if (failureWindow.writes >= kFailureWritesPerMinute) {
      failureWindow.dropped += 1;
      return false;
    }
    failureWindow.writes += 1;
    return true;
  };

  const prune = (db, at) => {
    db.prepare("DELETE FROM sign_ins WHERE last_at < ?").run(at - kRetentionMs);
    const trim = db.prepare(
      "DELETE FROM sign_ins WHERE kept = ? AND id NOT IN (SELECT id FROM sign_ins WHERE kept = ? ORDER BY last_at DESC, id DESC LIMIT ?)",
    );
    trim.run(1, 1, kMaxKeptRows);
    trim.run(0, 0, kMaxFailureRows);
  };

  // Best effort: the list must never stop a sign-in.
  const record = ({ result, ip, browser, actor }) => {
    try {
      if (!kSignInResults.includes(result)) return;
      const db = getDb();
      if (!db) return;
      const at = now();
      const kept = kKeptResults.has(result);
      if (!kept && !admitFailure(at)) return;
      const row = {
        ip: sanitizeLabel(ip || "unknown", { maxLength: 64 }),
        browser: sanitizeLabel(browser || "", { maxLength: kMaxBrowserLength }),
        actor: sanitizeLabel(actor || "", { maxLength: 16 }),
      };
      if (!kept) {
        const repeated = db
          .prepare("UPDATE sign_ins SET last_at = ?, attempts = attempts + 1 WHERE kept = 0 AND result = ? AND ip = ? AND browser = ? AND actor = ? AND last_at > ?")
          .run(at, result, row.ip, row.browser, row.actor, at - kRepeatWindowMs);
        if (Number(repeated.changes) > 0) return;
      }
      db.prepare("INSERT INTO sign_ins (first_at, last_at, attempts, result, kept, ip, browser, actor) VALUES (?, ?, 1, ?, ?, ?, ?, ?)")
        .run(at, at, result, kept ? 1 : 0, row.ip, row.browser, row.actor);
      prune(db, at);
    } catch (error) {
      logger.warn(`[auth] sign-in list could not be written: ${error?.code || error?.message || error}`);
    }
  };

  const list = ({ limit = 50 } = {}) =>
    getDb()
      .prepare("SELECT id, first_at, last_at, attempts, result, ip, browser, actor FROM sign_ins WHERE last_at >= ? ORDER BY last_at DESC, id DESC LIMIT ?")
      .all(now() - kRetentionMs, Math.max(1, Math.min(kMaxListed, Math.trunc(Number(limit)) || 50)))
      .map((row) => ({
        id: Number(row.id),
        firstAt: Number(row.first_at),
        lastAt: Number(row.last_at),
        attempts: Number(row.attempts),
        result: String(row.result),
        ip: String(row.ip),
        browser: String(row.browser),
        actor: String(row.actor),
      }));

  return { record, list };
};

module.exports = { createSignInsStore, kFailureWritesPerMinute, kMaxListed, kSignInResults };
