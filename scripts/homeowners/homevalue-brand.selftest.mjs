#!/usr/bin/env node
/**
 * Client-facing and agent-facing copy must not say Fello or RTello.
 * Internal identifiers and third-party Fello (hifello.com) matching stay as-is.
 *
 *   npm run homevalue-brand:test
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  renderWelcomeEmailHtml,
  renderWelcomeEmailText,
  welcomeEmailSubject,
  renderValueEmailHtml,
  renderValueEmailText,
  valueEmailSubject,
} from "../../src/lib/homeowners/email.ts";
import { notifyAssignedAgent } from "../../src/lib/homeowners/agentAlert.ts";
import { renderHighIntentBlock } from "../../src/lib/reports/highIntent.ts";
import { renderPropertyIntelEmail, renderSegmentWatchEmail } from "../../src/lib/reports/daily.ts";
import { guideEmailHtml } from "../../src/lib/guides/email.ts";
import { rebateEmailHtml } from "../../src/lib/rebate/email.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const LEGACY = /fello|rtello|hifello/i;
const POSTAL = "8945 W Russell Rd #170, Las Vegas, NV 89148";
process.env.HOMEOWNER_POSTAL_ADDRESS = POSTAL;

function assertNoLegacy(label, text) {
  assert.equal(LEGACY.test(text), false, `${label} must not mention Fello or RTello`);
}

function stripComments(src) {
  return src
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/^\s*\/\/.*$/gm, " ");
}

function walk(dir, acc = []) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const st = statSync(path);
    if (st.isDirectory()) walk(path, acc);
    else if (/\.(ts|tsx|js|mjs)$/.test(name)) acc.push(path);
  }
  return acc;
}

const now = "2026-12-27T12:00:00.000Z";
const home = {
  id: "brand-selftest",
  token: "brand-selftest-token",
  firstName: "Sarah",
  lastName: "Sample",
  email: "sarah@example.com",
  address: "1234 Sample Ave",
  city: "Las Vegas",
  state: "NV",
  zip: "89148",
  subscribed: true,
  source: "brand-selftest",
  createdAt: now,
  updatedAt: now,
  estimates: [{ date: "2026-12-27", value: 625000, low: 595000, high: 655000 }],
  views: [],
};

assertNoLegacy("welcome subject", welcomeEmailSubject(home));
assertNoLegacy("welcome html", renderWelcomeEmailHtml(home, "seller-lead"));
assertNoLegacy("welcome text", renderWelcomeEmailText(home, "seller-lead"));
assertNoLegacy("welcome no-estimate html", renderWelcomeEmailHtml({ ...home, estimates: [] }));
assertNoLegacy("welcome no-estimate text", renderWelcomeEmailText({ ...home, estimates: [] }));
assertNoLegacy("value subject", valueEmailSubject(home));
assertNoLegacy("value html", renderValueEmailHtml(home));
assertNoLegacy("value text", renderValueEmailText(home));

const emailSrc = stripComments(readFileSync(join(ROOT, "src/lib/homeowners/email.ts"), "utf8"));
assertNoLegacy("homeowner email source", emailSrc);
assert.match(emailSrc, /Your cash-offer request, next steps/);

assertNoLegacy("guide email", guideEmailHtml("Sarah"));
assertNoLegacy("rebate email", rebateEmailHtml("Sarah"));

const unsub = stripComments(readFileSync(join(ROOT, "src/app/api/dashboard/unsubscribe/route.ts"), "utf8"));
assertNoLegacy("unsubscribe page", unsub);

const fubActivity = stripComments(readFileSync(join(ROOT, "src/lib/homeowners/fubActivity.ts"), "utf8"));
assertNoLegacy("FUB activity tags and notes", fubActivity);
assert.match(fubActivity, /Home Value Dashboard/);
assert.match(fubActivity, /Home Value Request/);

const highIntentPage = stripComments(
  readFileSync(join(ROOT, "src/app/admin/high-intent/page.tsx"), "utf8"),
).replace(/felloBudgetMs/g, "");
assertNoLegacy("high-intent page visible copy", highIntentPage);
assert.match(highIntentPage, /seller inquiries already in Follow Up Boss/);

const person = {
  groupKey: "e:ada@example.com",
  name: "Ada Seller",
  address: "10 Quiet Ridge Ave",
  token: "tok-ada",
  fubPersonId: "4242",
  assignedAgent: "Riley Chen",
  score: 100,
  scoreRounded: 100,
  reason: "Score 100: Cash offer",
  repeatViewerCapped: false,
  repeatViewerPoints: 0,
  actions: [{ label: "Cash offer", when: "Dec 16, 2026 PT" }],
  breakdown: [],
};
const intentBlock = renderHighIntentBlock([person], {
  href: "https://home.therolandteam.com/admin/high-intent",
  fubSubdomain: "therolandteam1",
});
assertNoLegacy("high-intent email block", intentBlock);

const daily = {
  lookbackDays: 45,
  newListings: [],
  newSolds: [],
  newExpired: [],
  highIntent: [person],
  matchFormer: () => null,
  referral: {
    autoEnabled: false,
    cardCount: 0,
    openCount: 0,
    ingested: [],
    mlsListing: [],
    emailedKeys: [],
  },
  pulled: { listings: 0, solds: 0, expired: 0 },
  matched: { listings: 0, solds: 0, expired: 0 },
};
assertNoLegacy("segment watch email", renderSegmentWatchEmail(daily));
assertNoLegacy("property intel email", renderPropertyIntelEmail(daily));

const sent = [];
const alert = await notifyAssignedAgent(
  {
    firstName: "Ada",
    lastName: "Owner",
    email: "ada@example.com",
    phone: "7025550100",
    address: "10 Quiet Ridge Ave, Henderson, NV 89052",
    tags: ["Requested CMA"],
    message: "Condition: needs paint",
  },
  {
    force: true,
    signal: "New Home-Value Lead",
    deps: {
      env: {
        AGENT_ALERTS_ENABLED: "true",
        RESEND_API_KEY: "test-key",
      },
      async findPerson() {
        return {
          id: "56",
          inPond: false,
          assignedUserId: 7,
          assignedEmail: "pat@example.com",
          assignedName: "Pat Agent",
        };
      },
      async send(message) {
        sent.push(message);
        return { sent: true };
      },
    },
  },
);
assert.equal(alert.sent, true);
assert.equal(sent.length, 1);
assertNoLegacy("agent alert subject", sent[0].subject);
assertNoLegacy("agent alert html", sent[0].html);
assertNoLegacy("agent alert text", sent[0].text);

const clientRoots = [
  join(ROOT, "src/app/(site)"),
  join(ROOT, "src/app/(homeowner)"),
  join(ROOT, "src/app/embed"),
  join(ROOT, "src/components"),
];
for (const root of clientRoots) {
  for (const file of walk(root)) {
    const visible = stripComments(readFileSync(file, "utf8"));
    assertNoLegacy(file.slice(ROOT.length), visible);
  }
}

console.log("ok  homevalue brand");
