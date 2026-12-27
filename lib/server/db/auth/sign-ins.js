const { sanitizeLabel } = require("../../utils/sanitize-label");

// Every sign-in to the page: when, from which address, with which browser and
// how it ended. Never a password, code, cookie, token or email.
//
// A sign-in and a sign-out always get their own row. An attempt that did not
// get in repeats the row of the same address, browser and result while that is
// under an hour old, and past kFailureWritesPerMinute it is not written. One
// blocked on the public address (anyone can send those) repeats by address
// alone, counts against a budget of its own, and never takes a sign-in's place
// in the list. So a flood can neither fill the disk nor hide a sign-in or a
// wrong password on the page.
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
  const failureWindows = { blocked: null, other: null };

  const admitFailure = (at, result) => {
    const kind = result === "blocked" ? "blocked" : "other";
    if (!failureWindows[kind] || at - failureWindows[kind].startedAt >= 60_000) {
      const dropped = failureWindows[kind]?.dropped;
      if (dropped) logger.warn(`[auth] sign-in list left out ${dropped} failed attempts in one minute`);
      failureWindows[kind] = { startedAt: at, writes: 0, dropped: 0 };
    }
    const failureWindow = failureWindows[kind];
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
      if (!kept && !admitFailure(at, result)) return;
      const row = {
        ip: sanitizeLabel(ip || "unknown", { maxLength: 64 }),
        browser: sanitizeLabel(browser || "", { maxLength: kMaxBrowserLength }),
        actor: sanitizeLabel(actor || "", { maxLength: 16 }),
      };
      if (!kept) {
        const repeated = db
          .prepare(
            "UPDATE sign_ins SET last_at = ?, attempts = attempts + 1, browser = ? WHERE kept = 0 AND result = ? AND ip = ? AND (result = 'blocked' OR browser = ?) AND actor = ? AND last_at > ?",
          )
          .run(at, row.browser, result, row.ip, row.browser, row.actor, at - kRepeatWindowMs);
        if (Number(repeated.changes) > 0) return;
      }
      db.prepare("INSERT INTO sign_ins (first_at, last_at, attempts, result, kept, ip, browser, actor) VALUES (?, ?, 1, ?, ?, ?, ?, ?)")
        .run(at, at, result, kept ? 1 : 0, row.ip, row.browser, row.actor);
      prune(db, at);
    } catch (error) {
      logger.warn(`[auth] sign-in list could not be written: ${error?.code || error?.message || error}`);
    }
  };

  // Newest first: up to `limit` of each of sign-ins and sign-outs, tries on the
  // page that did not get in, and tries blocked on the public address.
  const list = ({ limit = 50 } = {}) => {
    const cap = Math.max(1, Math.min(kMaxListed, Math.trunc(Number(limit)) || 50));
    const read = (where) =>
      getDb()
        .prepare(`SELECT id, first_at, last_at, attempts, result, ip, browser, actor FROM sign_ins WHERE last_at >= ? AND ${where} ORDER BY last_at DESC, id DESC LIMIT ?`)
        .all(now() - kRetentionMs, cap);
    return [...read("kept = 1"), ...read("kept = 0 AND result <> 'blocked'"), ...read("result = 'blocked'")]
      .sort((a, b) => Number(b.last_at) - Number(a.last_at) || Number(b.id) - Number(a.id))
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
  };

  return { record, list };
};

module.exports = { createSignInsStore, kFailureWritesPerMinute, kMaxListed, kSignInResults };
