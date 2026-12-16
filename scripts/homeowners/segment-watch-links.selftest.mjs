#!/usr/bin/env node
/**
 * Segment Watch card links. No network.
 *
 * Referral watch is rendered by the Referral Watch block (#233), which links to
 * /admin/referral-watch. Its count comes from data.referral, built by
 * buildReferralReport (listing-side name match while REFERRAL_WATCH_AUTO_ENABLED
 * is off). Newly listed keeps the #231 link to /admin/listings.
 */
import assert from "node:assert/strict";
import { renderSegmentWatchEmail, seedRosterForReport } from "../../src/lib/reports/daily.ts";
import { buildReferralReport } from "../../src/lib/referralWatch/report.ts";

function referralFor(d) {
  return buildReferralReport({
    autoEnabled: false,
    alerts: [],
    propertyRefs: [],
    solds: d.newSolds,
    listings: d.newListings,
    matchName: d.matchFormer,
    roster: [],
  });
}

const html = renderSegmentWatchEmail({
  lookbackDays: 45,
  newListings: [{ listAgent: "Pat Former", mlsNumber: "1", address: "1 Main", city: "", zip: "", price: 1, date: "", dom: null, buyerAgent: "", status: "Active", contact: { token: "t", firstName: "A", lastName: "B", email: "a@b.com" } }],
  newSolds: [{ listAgent: "Pat Former", buyerAgent: "Sam Buyer", mlsNumber: "2", address: "2 Main", city: "", zip: "", price: 1, date: "", dom: null, status: "Sold", contact: { token: "t2", firstName: "C", lastName: "D", email: "c@d.com" } }],
  newExpired: [{ mlsNumber: "9", address: "4131 North Lamont Street", city: "Las Vegas", zip: "89130", listPrice: 1, expiredDate: "2026-12-01", dom: null, lastStatus: "Exp", contact: { token: "pam", firstName: "Pamela", lastName: "Persaud", email: "pam@example.com", fubPersonId: "555" } }],
  matchFormer: (name) => (name === "Pat Former" ? "Pat Former" : null),
  referral: referralFor({
    newListings: [{ listAgent: "Pat Former" }],
    newSolds: [{ listAgent: "Pat Former", buyerAgent: "Sam Buyer" }],
    matchFormer: (name) => (name === "Pat Former" ? "Pat Former" : null),
  }),
  pulled: { listings: 1, solds: 1, expired: 0 },
  matched: { listings: 1, solds: 1, expired: 0 },
});

function hrefFor(label) {
  const at = html.indexOf(label);
  assert.ok(at > 0, label);
  const matches = [...html.slice(Math.max(0, at - 700), at).matchAll(/href="([^"]+)"/g)];
  assert.ok(matches.length > 0, label);
  return matches[matches.length - 1][1];
}

assert.match(hrefFor("⚠️ Referral watch"), /\/admin\/referral-watch$/);
assert.match(hrefFor("Newly listed"), /\/admin\/listings$/);
assert.match(hrefFor("Closings (your database)"), /\/admin\/closings$/);
assert.doesNotMatch(hrefFor("Closings (your database)"), /former=1/);
assert.match(hrefFor("Expired sellers"), /\/admin\/expireds$/);
assert.match(html, /Pamela Persaud/);
assert.match(html, /https:\/\/therolandteam1\.followupboss\.com\/2\/people\/view\/555/);
assert.match(html, /4131 North Lamont Street/);

const buyerOnly = renderSegmentWatchEmail({
  lookbackDays: 45,
  newListings: [],
  newSolds: [{ listAgent: "Other Agent", buyerAgent: "Pat Former", mlsNumber: "3", address: "3 Main", city: "", zip: "", price: 1, date: "", dom: null, status: "Sold", contact: { token: "t3", firstName: "E", lastName: "F", email: "e@f.com" } }],
  newExpired: [],
  matchFormer: (name) => (name === "Pat Former" ? "Pat Former" : null),
  referral: referralFor({
    newListings: [],
    newSolds: [{ listAgent: "Other Agent", buyerAgent: "Pat Former" }],
    matchFormer: (name) => (name === "Pat Former" ? "Pat Former" : null),
  }),
  pulled: { listings: 0, solds: 1, expired: 0 },
  matched: { listings: 0, solds: 1, expired: 0 },
});
const referralAt = buyerOnly.indexOf("Referral watch");
assert.match(buyerOnly.slice(referralAt, referralAt + 400), />0 new</);

let seedCalls = 0;
await seedRosterForReport(true, async () => {
  seedCalls++;
  return { upserted: 1 };
});
assert.equal(seedCalls, 0);
await seedRosterForReport(false, async () => {
  seedCalls++;
  return { upserted: 1 };
});
assert.equal(seedCalls, 1);

console.log("ok  segment watch links");
