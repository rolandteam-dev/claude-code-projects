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
import {
  DEFAULT_INTENT_SCORE_HALF_LIFE_DAYS,
  INTENT_SCORE_WEIGHTS,
  REPEAT_VIEWER_SCORE_CAP,
  readIntentScoreHalfLifeDays,
  scoreIntentSignals,
} from "../../src/lib/homeowners/intentScore.ts";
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

const dayMs = 86_400_000;
const scoreNow = new Date("2026-12-13T00:00:00.000Z");
const daysBefore = (days) => new Date(scoreNow.getTime() - days * dayMs).toISOString();

assert.equal(DEFAULT_INTENT_SCORE_HALF_LIFE_DAYS, 30);
assert.equal(INTENT_SCORE_WEIGHTS.list_with_us, 100);
assert.equal(INTENT_SCORE_WEIGHTS.cash_offer, 100);
assert.equal(INTENT_SCORE_WEIGHTS.requested_cma, 60);
assert.equal(INTENT_SCORE_WEIGHTS.equity_calculator, 35);
assert.equal(INTENT_SCORE_WEIGHTS.home_value_request, 35);
assert.equal(INTENT_SCORE_WEIGHTS.repeat_viewer, 15);
assert.equal(REPEAT_VIEWER_SCORE_CAP, 99);
assert.ok(REPEAT_VIEWER_SCORE_CAP < INTENT_SCORE_WEIGHTS.list_with_us);

const prevHalfLife = process.env.INTENT_SCORE_HALF_LIFE_DAYS;
try {
  delete process.env.INTENT_SCORE_HALF_LIFE_DAYS;
  assert.equal(readIntentScoreHalfLifeDays(), 30);
  for (const bad of ["", "   ", "0", "-4", "nope", "Infinity"]) {
    process.env.INTENT_SCORE_HALF_LIFE_DAYS = bad;
    assert.equal(readIntentScoreHalfLifeDays(), 30, bad);
  }
  process.env.INTENT_SCORE_HALF_LIFE_DAYS = "15";
  assert.equal(readIntentScoreHalfLifeDays(), 15);
  delete process.env.INTENT_SCORE_HALF_LIFE_DAYS;
} finally {
  if (prevHalfLife === undefined) delete process.env.INTENT_SCORE_HALF_LIFE_DAYS;
  else process.env.INTENT_SCORE_HALF_LIFE_DAYS = prevHalfLife;
}

function signal(action, ageDays, key, channel) {
  return { action, channel, occurredAt: daysBefore(ageDays), dedupeKey: key };
}

const freshList = scoreIntentSignals([signal("list_with_us", 0, "list-now")], { now: scoreNow, halfLifeDays: 30 });
assert.equal(freshList.score, 100);
assert.equal(freshList.rounded, 100);
assert.equal(freshList.reason, "Score 100: List With Us (today)");

const oneHalf = scoreIntentSignals([signal("list_with_us", 30, "list-30")], { now: scoreNow, halfLifeDays: 30 });
assert.equal(oneHalf.score, 50);
assert.equal(oneHalf.rounded, 50);
assert.equal(oneHalf.reason, "Score 50: List With Us (30d ago)");
assert.equal(oneHalf.breakdown[0].points, 50);
assert.equal(oneHalf.breakdown[0].weight, 100);

const twoHalf = scoreIntentSignals([signal("cash_offer", 60, "cash-60")], { now: scoreNow, halfLifeDays: 30 });
assert.equal(twoHalf.score, 25);
assert.equal(twoHalf.breakdown[0].ageLabel, "60d ago");

const slower = scoreIntentSignals([signal("list_with_us", 30, "list-slow")], { now: scoreNow, halfLifeDays: 60 });
assert.ok(Math.abs(slower.score - 100 * 0.5 ** 0.5) < 1e-9);
assert.equal(slower.rounded, 71);

const ignored = scoreIntentSignals(
  [
    { action: "list_with_us", occurredAt: "not-a-date", dedupeKey: "bad" },
    signal("cash_offer", 0, "cash-ok"),
    signal("cash_offer", 0, "cash-ok"),
  ],
  { now: scoreNow, halfLifeDays: 30 },
);
assert.equal(ignored.score, 100);
assert.equal(ignored.breakdown.length, 1);

const future = scoreIntentSignals(
  [{ action: "list_with_us", occurredAt: daysBefore(-1), dedupeKey: "future" }],
  { now: scoreNow, halfLifeDays: 30 },
);
assert.equal(future.score, 100);
assert.equal(future.reason, "Score 100: List With Us (today)");

const mixParts = [
  100 * 0.5 ** (2 / 30),
  100 * 0.5 ** (10 / 30),
  60 * 0.5 ** (5 / 30),
  35,
];
const mixExpected = mixParts.reduce((sum, n) => sum + n, 0);
const mix = scoreIntentSignals(
  [
    signal("cash_offer", 2, "mix-cash"),
    signal("list_with_us", 10, "mix-list"),
    signal("requested_cma", 5, "mix-cma"),
    signal("equity_calculator", 0, "mix-eq"),
  ],
  { now: scoreNow, halfLifeDays: 30 },
);
assert.ok(Math.abs(mix.score - mixExpected) < 1e-6);
assert.equal(mix.rounded, 263);
assert.equal(mix.reason, "Score 263: Cash offer (2d ago) + 3 other actions");
assert.equal(mix.breakdown.length, 4);
assert.equal(mix.breakdown[0].action, "cash_offer");
assert.equal(mix.repeatViewerCapped, false);

const sixViews = scoreIntentSignals(
  Array.from({ length: 6 }, (_, i) => signal("repeat_viewer", 0, `view-6-${i}`)),
  { now: scoreNow, halfLifeDays: 30 },
);
assert.equal(sixViews.score, 90);
assert.equal(sixViews.repeatViewerCapped, false);

const eightViews = scoreIntentSignals(
  Array.from({ length: 8 }, (_, i) => signal("repeat_viewer", 0, `view-8-${i}`)),
  { now: scoreNow, halfLifeDays: 30 },
);
assert.equal(eightViews.repeatViewerPoints, 120);
assert.equal(eightViews.score, REPEAT_VIEWER_SCORE_CAP);
assert.equal(eightViews.repeatViewerCapped, true);
assert.ok(eightViews.score < freshList.score);
assert.equal(eightViews.reason, "Score 99: Repeat viewer (today) + 7 other actions");

process.env.INTENT_SCORE_HALF_LIFE_DAYS = "60";
try {
  const fromEnv = scoreIntentSignals([signal("list_with_us", 30, "env-half")], { now: scoreNow });
  assert.ok(Math.abs(fromEnv.score - 100 * 0.5 ** 0.5) < 1e-9);
} finally {
  if (prevHalfLife === undefined) delete process.env.INTENT_SCORE_HALF_LIFE_DAYS;
  else process.env.INTENT_SCORE_HALF_LIFE_DAYS = prevHalfLife;
}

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
], new Set(["seen:ada"]), { now: scoreNow, halfLifeDays: 30 });

assert.equal(people.length, 2);
assert.equal(people[0].name, "Ada Seller");
assert.equal(people[0].actions.map((a) => a.label).join("|"), "List With Us|Cash offer (form)");
assert.equal(people[0].actions.some((a) => a.label === "Requested CMA"), false);
assert.equal(people[0].breakdown.some((line) => line.action === "requested_cma"), true);
assert.match(people[0].reason, /^Score \d+: Cash offer \(\d+d ago\) \+ 2 other actions$/);
assert.equal(people[0].assignedAgent, "Riley Chen");
assert.equal(people[1].name, "Ben Watcher");
assert.equal(people[1].actions[0].label, "Repeat viewer");
assert.match(people[1].reason, /^Score \d+: Repeat viewer \(\d+d ago\)$/);
assert.ok(people[0].score > people[1].score);
assert.equal(people.some((p) => p.name === "Gone"), false);

const ranked = selectHighIntent(
  [
    hit({ dedupeKey: "erin-list", action: "list_with_us", occurredAt: daysBefore(30), who: who({ token: "tok-erin", email: "erin@example.com", firstName: "Erin", lastName: "Old" }) }),
    hit({ dedupeKey: "casey-cma", action: "requested_cma", occurredAt: daysBefore(0), who: who({ token: "tok-casey", email: "casey.rank@example.com", firstName: "Casey", lastName: "Cma" }) }),
    hit({ dedupeKey: "ada-list", action: "list_with_us", occurredAt: daysBefore(0), who: who({ token: "tok-ada2", email: "ada.rank@example.com", firstName: "Ada", lastName: "Fresh" }) }),
    ...Array.from({ length: 8 }, (_, i) =>
      hit({
        dedupeKey: `ben-view-${i}`,
        action: "repeat_viewer",
        occurredAt: daysBefore(0),
        who: who({ token: "tok-ben2", email: "ben.rank@example.com", firstName: "Ben", lastName: "Views" }),
      }),
    ),
    hit({ dedupeKey: "dana-cash", action: "cash_offer", occurredAt: daysBefore(2), who: who({ token: "tok-dana", email: "dana.rank@example.com", firstName: "Dana", lastName: "Mix" }) }),
    hit({ dedupeKey: "dana-list", action: "list_with_us", occurredAt: daysBefore(10), who: who({ token: "tok-dana", email: "dana.rank@example.com", firstName: "Dana", lastName: "Mix" }) }),
    hit({ dedupeKey: "dana-cma", action: "requested_cma", occurredAt: daysBefore(5), who: who({ token: "tok-dana", email: "dana.rank@example.com", firstName: "Dana", lastName: "Mix" }) }),
    hit({ dedupeKey: "dana-eq", action: "equity_calculator", occurredAt: daysBefore(0), who: who({ token: "tok-dana", email: "dana.rank@example.com", firstName: "Dana", lastName: "Mix" }) }),
  ],
  undefined,
  { now: scoreNow, halfLifeDays: 30 },
);
assert.deepEqual(ranked.map((p) => p.name), ["Dana Mix", "Ada Fresh", "Ben Views", "Casey Cma", "Erin Old"]);
assert.equal(ranked[0].scoreRounded, 263);
assert.equal(ranked[0].reason, "Score 263: Cash offer (2d ago) + 3 other actions");
assert.equal(ranked[1].score, 100);
assert.equal(ranked[2].score, 99);
const rankedBlock = renderHighIntentBlock(ranked, { href: "https://home.therolandteam.com/admin/high-intent" });
assert.match(rankedBlock, /Score 263: Cash offer \(2d ago\) \+ 3 other actions/);
assert.equal(rankedBlock.includes("$"), false);
assert.ok(rankedBlock.indexOf("Dana Mix") < rankedBlock.indexOf("Ada Fresh"));
assert.ok(rankedBlock.indexOf("Ada Fresh") < rankedBlock.indexOf("Ben Views"));
assert.ok(rankedBlock.indexOf("Ben Views") < rankedBlock.indexOf("Casey Cma"));
assert.ok(rankedBlock.indexOf("Casey Cma") < rankedBlock.indexOf("Erin Old"));
assert.equal(ranked[2].repeatViewerCapped, true);
assert.equal(ranked[3].score, 60);
assert.equal(ranked[4].score, 50);
assert.ok(ranked[1].score > ranked[2].score);

const olderViews = who({ token: "tok-oldv", email: "old.views@example.com", firstName: "Older", lastName: "Views" });
const newerViews = who({ token: "tok-newv", email: "new.views@example.com", firstName: "Newer", lastName: "Views" });
const tied = selectHighIntent(
  [
    ...Array.from({ length: 8 }, (_, i) => hit({ dedupeKey: `oldv-${i}`, action: "repeat_viewer", occurredAt: daysBefore(5), who: olderViews })),
    ...Array.from({ length: 8 }, (_, i) => hit({ dedupeKey: `newv-${i}`, action: "repeat_viewer", occurredAt: daysBefore(0), who: newerViews })),
  ],
  undefined,
  { now: scoreNow, halfLifeDays: 30 },
);
assert.equal(tied[0].name, "Newer Views");
assert.equal(tied[1].name, "Older Views");
assert.equal(tied[0].score, 99);
assert.equal(tied[1].score, 99);

const historyOnly = selectHighIntent([], undefined, {
  now: scoreNow,
  halfLifeDays: 30,
  history: [hit({ dedupeKey: "hist-only", action: "list_with_us", occurredAt: daysBefore(30), who: ada })],
});
assert.equal(historyOnly.length, 0);
const withHistory = selectHighIntent(
  [hit({ dedupeKey: "hist-view", action: "repeat_viewer", occurredAt: daysBefore(0), who: ada })],
  undefined,
  {
    now: scoreNow,
    halfLifeDays: 30,
    history: [hit({ dedupeKey: "hist-list", action: "list_with_us", occurredAt: daysBefore(30), who: ada })],
  },
);
assert.equal(withHistory.length, 1);
assert.equal(withHistory[0].actions.map((a) => a.label).join("|"), "Repeat viewer");
assert.equal(withHistory[0].score, 65);
assert.equal(withHistory[0].reason, "Score 65: List With Us (30d ago) + 1 other action");

const block = renderHighIntentBlock(people, { href: "https://home.therolandteam.com/admin/high-intent", fubSubdomain: "therolandteam1" });
assert.match(block, /High intent sellers — <span[^>]*>2 new<\/span>/);
assert.match(block, /https:\/\/therolandteam1\.followupboss\.com\/2\/people\/view\/4242/);
assert.match(block, /\/admin\/high-intent\?token=tok-ben/);
assert.match(block, /Assigned agent: Riley Chen/);
assert.match(block, /Assigned agent: —/);
assert.equal(block.includes("$"), false);
assert.equal(block.includes("672000"), false);
assert.match(block, /Score \d+: Cash offer/);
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
assert.equal(casey.scoreRounded, 35);
assert.equal(casey.reason, "Score 35: Equity calculator (today)");
assert.equal(casey.address.includes("500000"), false);
assert.equal(JSON.stringify(casey.breakdown).includes("500000"), false);

const saved = await store.getByToken("intent-test");
await store.upsert({ ...saved, subscribed: false, updatedAt: new Date().toISOString() });
const after = await loadHighIntent({
  lookbackDays: 2,
  dryRun: true,
  dedupe: false,
  lookupAgent: async () => "",
});
assert.equal(after.some((p) => p.email === "casey.ng@example.com"), false);

function homeowner(token, email, first, last, extra = {}) {
  return {
    id: token,
    token,
    firstName: first,
    lastName: last,
    email,
    phone: "7025550101",
    address: "1 Score St",
    city: "Henderson",
    state: "NV",
    zip: "89052",
    subscribed: true,
    source: "home-value",
    createdAt: scoreNow.toISOString(),
    updatedAt: scoreNow.toISOString(),
    estimates: [],
    views: [],
    ...extra,
  };
}

await store.upsert(homeowner("score-dana", "dana.score@example.com", "Dana", "Score"));
await recordHomeownerIntent(
  {
    action: "cash_offer",
    channel: "dashboard",
    occurredAt: scoreNow.toISOString(),
    token: "score-dana",
    email: "dana.score@example.com",
    assignedAgent: "Pat Agent",
  },
  { lookupAgent: async () => { throw new Error("agent was stored"); } },
);
await recordHomeownerIntent(
  {
    action: "list_with_us",
    channel: "dashboard",
    occurredAt: daysBefore(30),
    token: "score-dana",
    email: "dana.score@example.com",
    assignedAgent: "Pat Agent",
  },
  { lookupAgent: async () => { throw new Error("agent was stored"); } },
);
await store.upsert(homeowner("score-old", "old.only@example.com", "Old", "Only"));
await recordHomeownerIntent(
  {
    action: "list_with_us",
    channel: "dashboard",
    occurredAt: daysBefore(30),
    token: "score-old",
    email: "old.only@example.com",
    assignedAgent: "Pat Agent",
  },
  { lookupAgent: async () => "" },
);
await store.upsert(homeowner("score-view", "view.score@example.com", "Vera", "Views", {
  views: [daysBefore(2), daysBefore(1), daysBefore(0)],
}));

const scored = await loadHighIntent({
  lookbackDays: 5,
  now: scoreNow,
  dryRun: true,
  dedupe: false,
  lookupAgent: async () => "",
});
const dana = scored.find((p) => p.email === "dana.score@example.com");
assert.ok(dana);
assert.deepEqual(dana.actions.map((a) => a.label), ["Cash offer"]);
assert.equal(dana.score, 150);
assert.equal(dana.reason, "Score 150: Cash offer (today) + 1 other action");
assert.equal(dana.breakdown.find((line) => line.action === "list_with_us").points, 50);
assert.equal(dana.assignedAgent, "Pat Agent");
assert.equal(scored.some((p) => p.email === "old.only@example.com"), false);
const vera = scored.find((p) => p.email === "view.score@example.com");
assert.ok(vera);
assert.equal(vera.actions[0].label, "Repeat viewer");
assert.equal(vera.score, 15);
assert.equal(vera.reason, "Score 15: Repeat viewer (today)");
assert.equal(JSON.stringify(scored).includes("$"), false);

console.log("ok  high intent sellers");
