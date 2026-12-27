import { h } from "preact";
import { useState } from "preact/hooks";
import htm from "htm";
import { ActionButton } from "./action-button.js";
import { Badge } from "./badge.js";
import { InlineErrorChip } from "./inline-error-chip.js";
import { useCachedFetch } from "../hooks/use-cached-fetch.js";
import { fetchSignIns } from "../lib/api.js";
import { formatLocaleDateTime } from "../lib/format.js";

const html = htm.bind(h);

export const kSignInsKey = "/api/auth/sign-ins";
const kShortCount = 5;
const kShortNotSignedIn = 2;
const kGotIn = new Set(["signed_in", "signed_out"]);

// The first rows always leave room for real sign-ins: anyone on the internet
// can add blocked ones.
const shortList = (entries) => {
  let others = 0;
  return entries.filter((entry) => kGotIn.has(entry.result) || ++others <= kShortNotSignedIn).slice(0, kShortCount);
};

const kResults = {
  signed_in: { label: "Signed in", tone: "neutral" },
  signed_out: { label: "Signed out", tone: "neutral" },
  failed: { label: "Wrong password", tone: "warn" },
  rate_limited: { label: "Too many tries", tone: "warn" },
  refused: { label: "Refused", tone: "warn" },
  blocked: { label: "Blocked, not on Tailscale", tone: "warn" },
};

const kBrowsers = [
  [/\bEdgA?(?:iOS)?\//, "Edge"],
  [/\b(?:OPR|Opera)\//, "Opera"],
  [/\b(?:Firefox|FxiOS)\//, "Firefox"],
  [/(?:Chrome|CriOS)\//, "Chrome"],
  [/\bSafari\//, "Safari"],
];
const kDevices = [
  [/\biPhone\b/, "iPhone"],
  [/\biPad\b/, "iPad"],
  [/\bAndroid\b/, "Android"],
  [/\bCrOS\b/, "Chromebook"],
  [/\bMacintosh\b/, "Mac"],
  [/\bWindows\b/, "Windows"],
  [/\bLinux\b/, "Linux"],
];

export const describeBrowser = (userAgent) => {
  const text = String(userAgent || "");
  const pick = (list) => list.find(([pattern]) => pattern.test(text))?.[1] || "";
  const browser = pick(kBrowsers);
  const device = pick(kDevices);
  if (browser && device) return `${browser} on ${device}`;
  return browser || device || text.slice(0, 60) || "Unknown browser";
};

const describeAddress = (ip) => (ip === "127.0.0.1" || ip === "::1" ? "this server" : ip || "unknown address");

const SignInRow = ({ entry }) => {
  const result = kResults[entry.result] || { label: entry.result, tone: "neutral" };
  return html`
    <li class="space-y-1">
      <div class="flex items-center justify-between gap-2">
        <span class="home-list-name" title=${entry.browser}>${describeBrowser(entry.browser)}</span>
        <${Badge} tone=${result.tone}>${result.label}${entry.attempts > 1 ? ` ×${entry.attempts}` : ""}</${Badge}>
      </div>
      <div class="flex items-center justify-between gap-2">
        <span class="home-mono break-all">${describeAddress(entry.ip)}</span>
        <span class="home-list-meta">${formatLocaleDateTime(entry.lastAt)}</span>
      </div>
    </li>
  `;
};

export const SignInsCard = ({ isActive = true }) => {
  const [showAll, setShowAll] = useState(false);
  const read = useCachedFetch(kSignInsKey, fetchSignIns, { enabled: isActive, maxAgeMs: 30_000 });
  if (read.error?.status === 403) return null;
  const entries = read.data?.signIns || [];
  const short = shortList(entries);
  const shown = showAll ? entries : short;
  return html`
    <section class="home-card">
      <div class="home-card-head">
        <h2 class="home-card-title">Sign-ins</h2>
        ${entries.length > short.length
          ? html`<${ActionButton}
              onClick=${() => setShowAll((open) => !open)}
              tone="ghost"
              idleLabel=${showAll ? "Show fewer" : "Show all"}
            />`
          : null}
      </div>
      ${read.error && !read.data
        ? html`<${InlineErrorChip}
            error=${read.error}
            headline="Couldn't read the sign-ins."
            onRetry=${() => read.refresh({ force: true }).catch(() => null)}
          />`
        : !read.data
          ? html`<p class="home-empty">Loading…</p>`
          : entries.length === 0
            ? html`<p class="home-empty">No sign-ins yet. Each one is listed here with its time, address and browser.</p>`
            : html`<ul class="space-y-3">
                ${shown.map((entry) => html`<${SignInRow} key=${entry.id} entry=${entry} />`)}
              </ul>`}
    </section>
  `;
};
