#!/usr/bin/env node
/**
 * Fello seller inquiries on the High intent section. No live Follow Up Boss.
 *
 * The named people are the Dec 16–17 Home Value examples and the earlier
 * leads from the task. Addresses here are fake. Message text follows Fello's
 * public description of a Follow Up Boss lead (source Fello, lead-type tag
 * or "Home Value" / "CMA" / "Cash Offer" in the note). Live event bodies
 * were not read.
 */
import assert from "node:assert/strict";
import {
  felloActionFromText,
  felloContactSuppressed,
  felloDedupeKey,
  felloNewSince,
  isFelloSource,
  isSellerInquiryType,
  pullFelloSellerIntent,
} from "../../src/lib/reports/felloIntent.ts";
import { recordHomeownerIntent } from "../../src/lib/homeowners/intentLog.ts";
import { INTENT_SCORE_WEIGHTS } from "../../src/lib/homeowners/intentScore.ts";
import { loadHighIntent, selectHighIntent } from "../../src/lib/reports/highIntent.ts";

const now = new Date("2026-12-17T13:30:00.000Z");

assert.equal(felloNewSince(now).toISOString(), "2026-12-16T08:00:00.000Z");
assert.equal(isFelloSource("Fello"), true);
assert.equal(isFelloSource("  fello connect "), true);
assert.equal(isFelloSource("The Roland Team Website"), false);
assert.equal(isSellerInquiryType("Seller Inquiry"), true);
assert.equal(isSellerInquiryType("seller_inquiry"), true);
assert.equal(isSellerInquiryType("Property Inquiry"), false);

assert.equal(felloActionFromText("Fello Home Value Lead"), "home_value_request");
assert.equal(felloActionFromText("New Lead from Fello\nLead type: Home Value"), "home_value_request");
assert.equal(felloActionFromText("Fello CMA Request"), "requested_cma");
assert.equal(felloActionFromText("Asked for a comparative market analysis"), "requested_cma");
assert.equal(felloActionFromText("Fello Cash Offer Lead"), "cash_offer");
assert.equal(felloActionFromText("Fello Seller Lead"), "cash_offer");
assert.equal(felloActionFromText("Home value and a CMA"), "requested_cma");
assert.equal(felloActionFromText("Cash offer plus a CMA"), "cash_offer");
assert.equal(felloActionFromText("Just saying hello"), null);
assert.equal(felloDedupeKey("9001"), "fello:9001");
assert.equal(felloContactSuppressed({ tags: ["Unsubscribed", "Bounced"] }), true);
assert.equal(felloContactSuppressed({ tags: ["Fello Home Value Lead"], emails: [{ status: "Bounced" }] }), true);
assert.equal(felloContactSuppressed({ tags: ["Fello Home Value Lead"], emails: [{ status: "Valid" }] }), false);

function person(id, first, last, extra = {}) {
  return {
    id: Number(id),
    firstName: first,
    lastName: last,
    source: extra.source ?? "Fello",
    emails: [{ value: extra.email || `p${id}@example.com`, status: extra.emailStatus || "Valid" }],
    phones: [{ value: "7025550199" }],
    addresses: [
      {
        street: extra.street || `${id} Example St`,
        city: extra.city || "Henderson",
        state: "NV",
        code: extra.zip || "89052",
      },
    ],
    tags: extra.tags ?? ["Fello Home Value Lead"],
    assignedTo: extra.assignedTo ?? "Riley Agent",
  };
}

function event(id, personId, message, created, extra = {}) {
  return {
    id,
    personId: Number(personId),
    source: extra.source ?? "Fello",
    type: extra.type ?? "Seller Inquiry",
    message,
    description: extra.description ?? "",
    created,
    property: extra.property,
  };
}

const people = [
  person("79492", "Gail", "Kirby", { street: "10 Kirby Example", tags: ["Fello Home Value Lead"] }),
  person("98236", "Lois", "Centeno"),
  person("102104", "Pamela", "Clein"),
  person("45057", "Nichol and Matthew", "Pieters", { street: "20 Pieters Example" }),
  person("70647", "Seraphina", "Lee", { tags: ["Unsubscribed", "Bounced", "Fello Home Value Lead"] }),
  person("93497", "Nancy", "Olson"),
  person("45782", "Patrick Carl", "Owens", { tags: ["Fello Home Value Lead", "Fello CMA Request"] }),
  person("45703", "Pamela and Paul", "Roach", { tags: ["Unsubscribed", "Fello Home Value Lead"] }),
  person("11111", "Ada", "Cash", { tags: ["Fello Cash Offer Lead"], street: "30 Cash Example" }),
  person("70648", "Bounce", "Only", { tags: ["Fello Home Value Lead"], emailStatus: "Bounced" }),
  person("22222", "Unmapped", "Note", { tags: ["Fello"] }),
  person("33333", "Store", "Unsub", { tags: ["Fello Home Value Lead"] }),
  person("44444", "Website", "Seller", { source: "Fello", tags: ["Seller"] }),
];

const events = [
  event(9001, "79492", "Fello Home Value Lead", "2026-12-16T18:00:00.000Z"),
  event(9002, "98236", "New Lead from Fello — Home Value", "2026-12-17T06:00:00.000Z"),
  event(9003, "102104", "New Lead from Fello", "2026-12-16T20:00:00.000Z", {
    description: "Lead type: Home Value",
  }),
  event(9004, "45057", "Viewed home value", "2026-12-17T12:00:00.000Z"),
  event(9005, "70647", "Fello Home Value Lead", "2026-12-16T19:00:00.000Z"),
  event(9006, "93497", "Fello Home Value Lead", "2026-11-20T18:00:00.000Z"),
  event(9007, "45782", "Fello Home Value Lead", "2026-11-18T18:00:00.000Z"),
  event(9008, "45782", "Fello CMA Request", "2026-11-19T18:00:00.000Z"),
  event(9009, "45703", "Fello Home Value Lead", "2026-12-16T18:30:00.000Z"),
  event(9010, "11111", "Fello Cash Offer Lead", "2026-12-16T16:00:00.000Z"),
  event(9011, "70648", "Fello Home Value Lead", "2026-12-16T17:00:00.000Z"),
  event(9012, "22222", "Just saying hello", "2026-12-16T17:30:00.000Z"),
  event(9013, "33333", "Fello Home Value Lead", "2026-12-16T21:00:00.000Z"),
  event(9014, "44444", "Fello Home Value Lead", "2026-12-16T22:00:00.000Z", {
    source: "The Roland Team Website",
  }),
  event(9015, "55555", "Fello Home Value Lead", "2026-10-01T18:00:00.000Z"),
  event(9016, "79492", "Fello Home Value Lead", "2026-12-16T18:00:00.000Z", { id: 9001 }),
];
events[15].id = 9001;

const page1 = events.slice(0, 10);
const page2 = events.slice(10);

let fetches = 0;
const fetchImpl = async (url) => {
  fetches += 1;
  const parsed = new URL(url);
  assert.equal(parsed.origin, "https://api.followupboss.com");
  if (parsed.pathname === "/v1/events") {
    assert.equal(parsed.searchParams.get("type"), "Seller Inquiry");
    assert.equal(parsed.searchParams.get("limit"), "100");
    assert.ok(parsed.searchParams.get("updatedAfter"));
    const next = parsed.searchParams.get("next");
    const batch = next === "page2" ? page2 : page1;
    return jsonResponse({
      events: batch,
      _metadata: { next: next ? null : "page2" },
    });
  }
  if (parsed.pathname === "/v1/people") {
    const ids = (parsed.searchParams.get("id") || "").split(",");
    assert.ok(ids.includes("79492"));
    return jsonResponse({ people: people.filter((row) => ids.includes(String(row.id))) });
  }
  throw new Error(`unexpected ${url}`);
};

function jsonResponse(body) {
  return {
    ok: true,
    status: 200,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

const writes = [];
const dry = await pullFelloSellerIntent({
  now,
  lookbackDays: 45,
  dryRun: true,
  apiKey: "test-key",
  fetchImpl,
  matchHomeowner: async (keys) => {
    if (keys.fubPersonId === "33333") {
      return {
        token: "store-unsub",
        firstName: "Store",
        lastName: "Unsub",
        email: "p33333@example.com",
        address: "1 Stored St",
        city: "Henderson",
        state: "NV",
        zip: "89052",
        fubPersonId: "33333",
        subscribed: false,
        views: [],
      };
    }
    return null;
  },
  record: async () => {
    throw new Error("dry run must not write intent events");
  },
});

assert.equal(dry.stats.inserted, 0);
assert.ok(dry.stats.pulled >= 12);
assert.equal(dry.stats.matched, 8);
const byPerson = new Map(dry.hits.map((hit) => [hit.who.fubPersonId, hit]));
for (const id of ["79492", "98236", "102104", "45057", "11111"]) {
  assert.ok(byPerson.has(id), id);
}
assert.equal(byPerson.get("79492").action, "home_value_request");
assert.equal(byPerson.get("79492").dedupeKey, "fello:9001");
assert.equal(byPerson.get("79492").who.firstName, "Gail");
assert.equal(byPerson.get("79492").who.address, "10 Kirby Example");
assert.equal(byPerson.get("79492").who.token, "");
assert.equal(byPerson.get("11111").action, "cash_offer");
assert.equal(byPerson.has("70647"), false);
assert.equal(byPerson.has("45703"), false);
assert.equal(byPerson.has("70648"), false);
assert.equal(byPerson.has("33333"), false);
assert.equal(byPerson.has("44444"), false);
assert.equal(byPerson.has("22222"), false);
assert.equal(byPerson.has("55555"), false);
const owens = dry.hits.filter((hit) => hit.who.fubPersonId === "45782");
assert.deepEqual(owens.map((hit) => hit.action).sort(), ["home_value_request", "requested_cma"]);
assert.equal(new Set(owens.map((hit) => hit.dedupeKey)).size, 2);
assert.equal(dry.hits.filter((hit) => hit.dedupeKey === "fello:9001").length, 1);
assert.ok(dry.stats.pulled > dry.stats.matched);

const logs = [];
const originalLog = console.log;
console.log = (...args) => logs.push(args.join(" "));
try {
  await pullFelloSellerIntent({
    now,
    lookbackDays: 45,
    dryRun: true,
    apiKey: "test-key",
    fetchImpl,
    matchHomeowner: async () => null,
    record: async () => false,
  });
} finally {
  console.log = originalLog;
}
assert.match(logs.join("\n"), /fello pulled=\d+ matched=\d+ inserted=0/);

writes.length = 0;
const live = await pullFelloSellerIntent({
  now,
  lookbackDays: 45,
  dryRun: false,
  apiKey: "test-key",
  fetchImpl,
  matchHomeowner: async () => null,
  record: async (draft) => {
    if (writes.includes(draft.dedupeKey)) return false;
    writes.push(draft.dedupeKey);
    return true;
  },
});
assert.equal(live.stats.inserted, live.stats.matched);
assert.ok(writes.includes("fello:9001"));
assert.equal(writes.includes("fello:9005"), false);
const again = await pullFelloSellerIntent({
  now,
  lookbackDays: 45,
  dryRun: false,
  apiKey: "test-key",
  fetchImpl,
  matchHomeowner: async () => null,
  record: async (draft) => {
    if (writes.includes(draft.dedupeKey)) return false;
    writes.push(draft.dedupeKey);
    return true;
  },
});
assert.equal(again.stats.inserted, 0);
assert.equal(again.stats.matched, live.stats.matched);

const missingKey = await pullFelloSellerIntent({
  now,
  lookbackDays: 45,
  dryRun: false,
  apiKey: "",
  fetchImpl: async () => {
    throw new Error("should not fetch without a key");
  },
  record: async () => {
    throw new Error("should not write without a key");
  },
});
assert.deepEqual(missingKey.stats, { pulled: 0, matched: 0, inserted: 0 });

function whoFrom(hit) {
  return hit.who;
}
const gail = dry.hits.find((hit) => hit.who.fubPersonId === "79492");
const nancy = dry.hits.find((hit) => hit.who.fubPersonId === "93497");
const cma = dry.hits.find((hit) => hit.dedupeKey === "fello:9008");
const freshCma = {
  ...cma,
  occurredAt: "2026-12-16T18:00:00.000Z",
  dedupeKey: "fello:9008",
};
const ranked = await loadHighIntent({
  lookbackDays: 45,
  now,
  dryRun: true,
  dedupe: true,
  lookupAgent: async () => "",
  loadFello: async () => dry,
});
const names = ranked.map((row) => row.name).sort();
assert.deepEqual(names, ["Ada Cash", "Gail Kirby", "Lois Centeno", "Nichol and Matthew Pieters", "Pamela Clein"]);
const gailRow = ranked.find((row) => row.fubPersonId === "79492");
assert.equal(gailRow.actions[0].label, "Home value request");
assert.equal(gailRow.address.includes("10 Kirby Example"), true);
assert.ok(gailRow.score <= INTENT_SCORE_WEIGHTS.home_value_request);
assert.ok(gailRow.score > 30);
assert.equal(ranked.some((row) => row.name.includes("Seraphina")), false);
assert.equal(ranked.some((row) => row.name.includes("Nancy")), false);
assert.equal(ranked.some((row) => row.name.includes("Owens")), false);
assert.equal(ranked.some((row) => row.name.includes("Roach")), false);

const owensWho = whoFrom(cma);
const withHistory = selectHighIntent(
  [
    {
      dedupeKey: freshCma.dedupeKey,
      action: freshCma.action,
      channel: "fello",
      occurredAt: freshCma.occurredAt,
      assignedAgent: "Riley Agent",
      who: owensWho,
    },
  ],
  undefined,
  {
    now,
    halfLifeDays: 30,
    history: [
      {
        dedupeKey: "fello:9007",
        action: "home_value_request",
        channel: "fello",
        occurredAt: "2026-11-18T18:00:00.000Z",
        assignedAgent: "Riley Agent",
        who: owensWho,
      },
    ],
  },
);
assert.equal(withHistory.length, 1);
assert.equal(withHistory[0].actions.map((action) => action.label).join("|"), "Requested CMA");
assert.ok(withHistory[0].breakdown.some((line) => line.action === "home_value_request"));
assert.ok(withHistory[0].breakdown.some((line) => line.action === "requested_cma"));
assert.ok(withHistory[0].score > INTENT_SCORE_WEIGHTS.requested_cma);
assert.ok(withHistory[0].score < INTENT_SCORE_WEIGHTS.requested_cma + INTENT_SCORE_WEIGHTS.home_value_request);

assert.equal(gail.who.subscribed, true);
assert.equal(nancy.action, "home_value_request");
assert.ok(fetches > 0);

delete process.env.FUB_API_KEY;
await recordHomeownerIntent(
  {
    action: "home_value_request",
    channel: "fello",
    dedupeKey: "fello:stored-79492",
    occurredAt: "2026-12-16T18:00:00.000Z",
    fubPersonId: "79492",
    firstName: "Gail",
    lastName: "Kirby",
    address: "10 Kirby Example",
    city: "Henderson",
    state: "NV",
    zip: "89052",
    email: "gail.stored@example.com",
    assignedAgent: "Riley Agent",
  },
  { lookupAgent: async () => "" },
);
const fromStore = await loadHighIntent({
  lookbackDays: 45,
  now,
  dryRun: true,
  dedupe: true,
  lookupAgent: async () => {
    throw new Error("stored fello row already has an agent");
  },
});
const storedGail = fromStore.find((row) => row.email === "gail.stored@example.com");
assert.ok(storedGail);
assert.equal(storedGail.name, "Gail Kirby");
assert.equal(storedGail.address.includes("10 Kirby Example"), true);
assert.equal(storedGail.actions[0].label, "Home value request");
assert.equal(storedGail.assignedAgent, "Riley Agent");

console.log("ok  fello high intent");
