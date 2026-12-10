#!/usr/bin/env node
/**
 * High intent sellers on the Segment Watch email.
 * No network. Asks are ranked, unsubscribed contacts drop out, and the section
 * renders without a dollar amount.
 */
import assert from "node:assert/strict";
import { homeownerStore } from "../../src/lib/homeowners/store.ts";
import {
  formatIntentWhen,
  intentDedupeKey,
  intentFromLeadTags,
  repeatViewerCrossings,
} from "../../src/lib/homeowners/intent.ts";
import { recordHomeownerIntent } from "../../src/lib/homeowners/intentLog.ts";
import { loadHighIntent, renderHighIntentBlock, selectHighIntent } from "../../src/lib/reports/highIntent.ts";
import { renderSegmentWatchEmail } from "../../src/lib/reports/daily.ts";

const at = (day, hour = "18:00:00.000Z") => `${day}T${hour}`;

const crossings = repeatViewerCrossings([
  at("2026-12-01"),
  at("2026-12-01", "20:00:00.000Z"),
  at("2026-12-02"),
  at("2026-12-03"),
  at("2026-12-04"),
  at("2026-12-10"),
  at("2026-12-11"),
  at("2026-12-12"),
]).map((c) => c.day);
assert.deepEqual(crossings, ["2026-12-03", "2026-12-10"]);

assert.equal(intentFromLeadTags(["Seller Lead", "List With Us", "Cash Offer"]), "list_with_us");
assert.equal(intentFromLeadTags(["Cash Offer"]), "cash_offer");
assert.equal(intentFromLeadTags(["Requested CMA"]), "requested_cma");
assert.equal(intentFromLeadTags(["Equity Calculator"]), "equity_calculator");
assert.equal(intentFromLeadTags(["Buyer Lead"]), null);
assert.equal(intentFromLeadTags(["Update Home Facts"]), null);

const when = formatIntentWhen("2026-12-09T22:14:00.000Z");
assert.match(when, /Dec 9, 2026/);
assert.match(when, /2:14/);
assert.match(when, /PM/);
assert.match(when, /PT$/);
assert.equal(formatIntentWhen("2026-12-09"), "Dec 9, 2026 PT");

const dayKey = intentDedupeKey("requested_cma", "e:ada@example.com", "dashboard", "2026-12-09T22:14:00.000Z");
const laterSameDay = intentDedupeKey("requested_cma", "e:ada@example.com", "dashboard", "2026-12-10T07:30:00.000Z");
assert.equal(dayKey, laterSameDay);

function who(over = {}) {
  return {
    token: "tok-ada",
    firstName: "Ada",
    lastName: "Seller",
    email: "ada@example.com",
    phone: "7025550100",
    address: "10 Palm St",
    city: "Henderson",
    state: "NV",
    zip: "89052",
    fubPersonId: "4242",
    subscribed: true,
    views: [],
    ...over,
  };
}

function hit(over) {
  return {
    dedupeKey: over.dedupeKey,
    action: over.action,
    channel: over.channel ?? "dashboard",
    occurredAt: over.occurredAt,
    assignedAgent: over.assignedAgent ?? "",
    who: over.who,
  };
}

const ada = who();
const ben = who({
  token: "tok-ben",
  firstName: "Ben",
  lastName: "Watcher",
  email: "ben@example.com",
  fubPersonId: "",
  address: "4 Quiet Ln",
  city: "Las Vegas",
  zip: "89135",
});

const people = selectHighIntent([
  hit({
    dedupeKey: "repeat:ben",
    action: "repeat_viewer",
    occurredAt: "2026-12-09T18:00:00.000Z",
    who: ben,
  }),
  hit({
    dedupeKey: "list:ada",
    action: "list_with_us",
    occurredAt: "2026-12-09T22:14:00.000Z",
    assignedAgent: "Riley Chen",
    who: ada,
  }),
  hit({
    dedupeKey: "cash:ada",
    action: "cash_offer",
    channel: "form",
    occurredAt: "2026-12-09T23:02:00.000Z",
    who: ada,
  }),
  hit({
    dedupeKey: "list:gone",
    action: "list_with_us",
    occurredAt: "2026-12-09T22:00:00.000Z",
    who: who({ token: "tok-gone", email: "gone@example.com", subscribed: false, firstName: "Gone" }),
  }),
  hit({
    dedupeKey: "seen:ada",
    action: "requested_cma",
    occurredAt: "2026-12-08T18:00:00.000Z",
    who: ada,
  }),
], new Set(["seen:ada"]));

assert.equal(people.length, 2);
assert.equal(people[0].name, "Ada Seller");
assert.equal(people[0].actions.map((a) => a.label).join("|"), "List With Us|Cash offer (form)");
assert.equal(people[0].assignedAgent, "Riley Chen");
assert.equal(people[1].name, "Ben Watcher");
assert.equal(people[1].actions[0].label, "Repeat viewer");
assert.equal(people.some((p) => p.name === "Gone"), false);

const block = renderHighIntentBlock(people, { href: "https://home.therolandteam.com/admin/high-intent", fubSubdomain: "therolandteam1" });
assert.match(block, /High intent sellers — <span[^>]*>2 new<\/span>/);
assert.match(block, /https:\/\/therolandteam1\.followupboss\.com\/2\/people\/view\/4242/);
assert.match(block, /\/admin\/high-intent\?token=tok-ben/);
assert.match(block, /Assigned agent: Riley Chen/);
assert.match(block, /Assigned agent: —/);
assert.equal(block.includes("$"), false);
assert.equal(block.includes("672000"), false);
assert.ok(block.indexOf("Ada Seller") < block.indexOf("Ben Watcher"));

const email = renderSegmentWatchEmail({
  lookbackDays: 45,
  newListings: [],
  newSolds: [],
  newExpired: [],
  highIntent: people,
  matchFormer: () => null,
  referral: {
    autoEnabled: false,
    cardCount: 1,
    openCount: 2,
    ingested: [],
    mlsListing: [],
    emailedKeys: [],
  },
  pulled: { listings: 0, solds: 0, expired: 0 },
  matched: { listings: 0, solds: 0, expired: 0 },
});
const referralAt = email.indexOf("Referral watch");
const intentAt = email.indexOf("High intent sellers");
const expiredAt = email.indexOf("Expired sellers");
assert.ok(referralAt > 0 && intentAt > referralAt && expiredAt > intentAt);
assert.equal(email.slice(intentAt, expiredAt).includes("$"), false);

const store = homeownerStore();
const occurredAt = new Date().toISOString();
await store.upsert({
  id: "intent-test",
  token: "intent-test",
  firstName: "Casey",
  lastName: "Ng",
  email: "casey.ng@example.com",
  phone: "7025550199",
  address: "88 Red Rock",
  city: "Las Vegas",
  state: "NV",
  zip: "89135",
  subscribed: true,
  source: "home-value",
  fubPersonId: "77",
  createdAt: occurredAt,
  updatedAt: occurredAt,
  estimates: [{ date: "2026-12-01", value: 500000 }],
  views: [],
});
await recordHomeownerIntent(
  {
    action: "equity_calculator",
    channel: "dashboard",
    occurredAt,
    token: "intent-test",
    email: "casey.ng@example.com",
  },
  { lookupAgent: async () => "Jordan Blake" },
);
const loaded = await loadHighIntent({
  lookbackDays: 2,
  dryRun: true,
  dedupe: false,
  lookupAgent: async () => {
    throw new Error("lookup should not run when the agent was stored");
  },
});
const casey = loaded.find((p) => p.email === "casey.ng@example.com");
assert.ok(casey);
assert.equal(casey.assignedAgent, "Jordan Blake");
assert.equal(casey.actions[0].label, "Equity calculator");
assert.equal(casey.address.includes("500000"), false);

const saved = await store.getByToken("intent-test");
await store.upsert({ ...saved, subscribed: false, updatedAt: new Date().toISOString() });
const after = await loadHighIntent({
  lookbackDays: 2,
  dryRun: true,
  dedupe: false,
  lookupAgent: async () => "",
});
assert.equal(after.some((p) => p.email === "casey.ng@example.com"), false);

console.log("ok  high intent sellers");
