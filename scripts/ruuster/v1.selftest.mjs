#!/usr/bin/env node
/**
 * Ruuster v1: listing picks, email rendering, sender identity, cadence,
 * signed clicks, bot filtering, and fail-closed send gates.
 * No network, no Follow Up Boss writes, no email send.
 *
 *   npm run ruuster:v1:test
 */
import assert from "node:assert/strict";
import { openBuyerAction, sealBuyerAction, sealBuyerLink } from "../../src/lib/buyer/link.ts";
import { fallbackCriteria, resolveCriteria } from "../../src/lib/ruuster/criteria.ts";
import { findListingsForCriteria, locationLabelFor, selectListings, subjectFor } from "../../src/lib/ruuster/listings.ts";
import { resolveSender } from "../../src/lib/ruuster/sender.ts";
import { cadenceDays, isDue } from "../../src/lib/ruuster/cadence.ts";
import { renderRuusterEmail } from "../../src/lib/ruuster/template.ts";
import { greetingFirstName } from "../../src/lib/ruuster/greeting.ts";
import { buildTemplateLinks, clickUrl, destinationFor, unsubscribeApiUrl } from "../../src/lib/ruuster/links.ts";
import { listingUrl, searchUrl, sellerUrl, withHomeAlertsUtm } from "../../src/lib/ruuster/brand.ts";
import { resolveAgentLoftListingUrl } from "../../src/lib/ruuster/listingDestination.ts";
import { gaMeasurementId } from "../../src/lib/analytics/ga.ts";
import { readFileSync } from "node:fs";
import { isScannerUserAgent, shouldIgnoreEngagementClick } from "../../src/lib/ruuster/bots.ts";
import { confirmationHtml, handleRuusterClick, landingHtml } from "../../src/lib/ruuster/click.ts";
import { GET as homeAlertsGoGet, POST as homeAlertsGoPost } from "../../src/app/api/home-alerts/go/route.ts";
import { GET as homeAlertsUnsubGet, POST as homeAlertsUnsubPost } from "../../src/app/api/home-alerts/unsubscribe/route.ts";
import { GET as ruusterGoGet, POST as ruusterGoPost } from "../../src/app/api/ruuster/go/route.ts";
import { GET as ruusterUnsubGet, POST as ruusterUnsubPost } from "../../src/app/api/ruuster/unsubscribe/route.ts";
import { memoryRuusterStore, resetMemoryRuusterStore } from "../../src/lib/ruuster/store.ts";
import { runRuusterSend } from "../../src/lib/ruuster/send.ts";
import { renderPreview } from "../../src/lib/ruuster/preview.ts";
import { logFubEvent } from "../../src/lib/ruuster/fub.ts";

import { PREVIEW_LISTINGS } from "../../src/lib/ruuster/fixtures.ts";
import { evaluateSendGate } from "../../src/lib/engine/policy.ts";

const SECRET = "buyer-link-test-secret";
const NOW = new Date("2026-06-15T17:00:00Z");
const UTM = "utm_source=home-alerts&utm_medium=email&utm_campaign=home-alerts";

const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const href = String(input);
  if (href.startsWith("https://therolandteam.com/home/")) {
    const mls = decodeURIComponent(href.slice("https://therolandteam.com/home/".length).split("?")[0] ?? "");
    return new Response(null, {
      status: 301,
      headers: { location: `/home/example-${mls}-henderson-nv-89014-testhash` },
    });
  }
  return originalFetch(input, init);
};

let passed = 0;
const cases = [];
function test(name, fn) {
  cases.push([name, fn]);
}

async function run() {
  for (const [name, fn] of cases) {
    try {
      await fn();
      passed++;
      console.log(`ok  ${name}`);
    } catch (e) {
      console.error(`FAIL ${name}\n`, e);
      process.exitCode = 1;
    }
  }
  console.log(`${passed}/${cases.length} passed${process.exitCode ? ", some FAILED" : ""}`);
}

async function withSecret(fn) {
  const saved = process.env.BUYER_LINK_SECRET;
  process.env.BUYER_LINK_SECRET = SECRET;
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env.BUYER_LINK_SECRET;
    else process.env.BUYER_LINK_SECRET = saved;
  }
}

function listing(overrides = {}) {
  return {
    id: overrides.id ?? "L1",
    mlsNumber: overrides.mlsNumber ?? "1000001",
    status: "Active",
    listPrice: overrides.listPrice ?? 525_000,
    address: {
      line1: overrides.line1 ?? "1234 Example Desert View Dr",
      city: overrides.city ?? "Henderson",
      state: "NV",
      postalCode: "89014",
      communitySlug: overrides.communitySlug,
    },
    beds: 3,
    baths: 2.5,
    sqft: 2140,
    propertyType: overrides.propertyType ?? "Single Family",
    description: "",
    photos: overrides.photos ?? ["https://cdn.repliers.io/example.jpg"],
    listedDate: overrides.listedDate ?? "2026-06-10",
    listingOffice: "Example Office",
    subdivision: overrides.subdivision === undefined ? "Green Valley" : overrides.subdivision,
    daysOnMarket: overrides.daysOnMarket ?? 5,
    history: overrides.history,
  };
}

const headers = (map = {}) => ({ get: (name) => map[name.toLowerCase()] ?? null });

test("fallback search is Henderson and Las Vegas single-family $350k–$750k", async () => {
  const criteria = fallbackCriteria();
  assert.deepEqual(criteria.cities, ["Henderson", "Las Vegas"]);
  assert.equal(criteria.minPrice, 350_000);
  assert.equal(criteria.maxPrice, 750_000);
  assert.equal(resolveCriteria({}).source, "fallback");
  const seen = [];
  await findListingsForCriteria(criteria, {
    now: NOW,
    getListings: async (filters) => {
      seen.push(filters);
      return { listings: [], total: 0, isSampleData: false };
    },
  });
  assert.equal(seen.length, 2);
  assert.deepEqual(
    seen.map((item) => item.city).sort(),
    ["Henderson", "Las Vegas"],
  );
  assert.equal(seen[0].minPrice, 350_000);
  assert.equal(seen[0].maxPrice, 750_000);
  assert.equal(seen[0].propertyType, "Single Family");
});

test("prior clicks and FUB price beat the fallback", () => {
  const fromClicks = resolveCriteria({ clicks: [{ city: "Henderson", price: 525_000 }] });
  assert.equal(fromClicks.source, "clicks");
  assert.deepEqual(fromClicks.cities, ["Henderson"]);
  const fromFub = resolveCriteria({ person: { price: 600_000, cities: ["Las Vegas"] } });
  assert.equal(fromFub.source, "fub");
  assert.deepEqual(fromFub.cities, ["Las Vegas"]);
});

test("listing pick prefers new listings and price drops, and needs a real price in the subject", () => {
  const picked = selectListings(
    [
      listing({ id: "old", mlsNumber: "9", daysOnMarket: 80, listedDate: "2026-01-01", listPrice: 500_000 }),
      listing({ id: "drop", mlsNumber: "8", daysOnMarket: 40, history: [{ date: "2026-06-01", event: "Price Change", price: 540_000 }] }),
      listing({ id: "new", mlsNumber: "7", daysOnMarket: 2 }),
      listing({ id: "condo", propertyType: "Condo", listPrice: 400_000 }),
      listing({ id: "vegas", city: "Las Vegas", mlsNumber: "6", daysOnMarket: 3 }),
    ],
    fallbackCriteria(),
    NOW,
  );
  assert.ok(picked.length >= 3);
  assert.equal(picked[0].badge?.kind, "new");
  assert.ok(picked.some((item) => item.badge?.kind === "drop"));
  assert.ok(!picked.some((item) => item.listing.propertyType === "Condo"));
  const subject = subjectFor(picked);
  assert.match(subject, /\$525K|\$5\d\dK|\$\d/);
  assert.match(subject, /Henderson|Las Vegas/);
});

test("listing card location uses the mapped community name, otherwise just the city", async () => {
  const matched = listing({
    id: "summerlin",
    mlsNumber: "2000001",
    city: "Las Vegas",
    line1: "100 Example Summerlin Pkwy",
    subdivision: "The Hills South",
    communitySlug: "summerlin",
  });
  assert.equal(locationLabelFor(matched), "Summerlin, Las Vegas");

  const rematched = listing({
    id: "green-valley",
    city: "Henderson",
    subdivision: "Green Valley",
  });
  assert.equal(locationLabelFor(rematched), "Green Valley, Henderson");

  const boulder = listing({
    id: "boulder",
    city: "Boulder City",
    subdivision: "none",
    communitySlug: "boulder-city",
  });
  assert.equal(locationLabelFor(boulder), "Boulder City");

  const noneSubdivision = listing({
    id: "none-sub",
    mlsNumber: "2000002",
    city: "Las Vegas",
    line1: "431 Fogg Street",
    subdivision: "none",
  });
  assert.equal(locationLabelFor(noneSubdivision), "Las Vegas");

  const rawMls = listing({
    id: "raw-mls",
    mlsNumber: "2000003",
    city: "Las Vegas",
    line1: "7984 Secretariat Lane",
    subdivision: "Wishing Well Ranch Amd",
  });
  assert.equal(locationLabelFor(rawMls), "Las Vegas");

  const picked = selectListings(
    [
      listing({
        id: "card-summerlin",
        mlsNumber: "2000011",
        city: "Las Vegas",
        line1: "100 Example Summerlin Pkwy",
        subdivision: "The Hills South",
        communitySlug: "summerlin",
        listPrice: 525_000,
        daysOnMarket: 2,
      }),
      listing({
        id: "card-none",
        mlsNumber: "2000012",
        city: "Las Vegas",
        line1: "431 Fogg Street",
        subdivision: "none",
        listPrice: 535_000,
        daysOnMarket: 3,
      }),
      listing({
        id: "card-raw",
        mlsNumber: "2000013",
        city: "Las Vegas",
        line1: "7984 Secretariat Lane",
        subdivision: "Wishing Well Ranch Amd",
        listPrice: 545_000,
        daysOnMarket: 4,
      }),
    ],
    { cities: ["Las Vegas"], minPrice: 350_000, maxPrice: 750_000, source: "fallback" },
    NOW,
  );
  assert.equal(picked.length, 3);
  assert.equal(picked.find((item) => item.listing.id === "card-summerlin")?.neighborhood, "Summerlin, Las Vegas");
  assert.equal(picked.find((item) => item.listing.id === "card-none")?.neighborhood, "Las Vegas");
  assert.equal(picked.find((item) => item.listing.id === "card-raw")?.neighborhood, "Las Vegas");

  await withSecret(() => {
    const criteria = { cities: ["Las Vegas"], minPrice: 350_000, maxPrice: 750_000, source: "fallback" };
    const sender = resolveSender(null);
    const links = buildTemplateLinks({ email: "alex@example.com", listings: picked, criteria, now: NOW });
    assert.ok(links);
    const rendered = renderRuusterEmail({
      firstName: "Alex",
      listings: picked,
      criteria,
      sender,
      links,
      env: { POSTAL_ADDRESS: "PO Box 1, Las Vegas, NV 89101" },
    });
    assert.match(rendered.html, /Summerlin, Las Vegas/);
    assert.match(rendered.text, /Summerlin, Las Vegas/);
    assert.match(rendered.html, />Las Vegas</);
    assert.match(rendered.text, /· Las Vegas/);
    assert.doesNotMatch(rendered.html, /none, Las Vegas/);
    assert.doesNotMatch(rendered.html, />none</);
    assert.doesNotMatch(rendered.html, /Wishing Well Ranch Amd/);
    assert.doesNotMatch(rendered.text, /none, Las Vegas/);
    assert.doesNotMatch(rendered.text, /Wishing Well Ranch Amd/);
    assert.doesNotMatch(rendered.html, /Black Mountain Golf/);
  });
});

test("From name is the assigned agent, with Mike Roland for pond or unassigned", () => {
  const assigned = resolveSender({ name: "Alex Agent", email: "alex@therolandteam.com" });
  assert.equal(assigned.from, "Alex Agent <alerts@mail.therolandteam.com>");
  assert.equal(assigned.replyTo, "alex@therolandteam.com");
  const pond = resolveSender({ name: "Pond Lead", email: "pond@therolandteam.com", inPond: true });
  assert.equal(pond.from, "Mike Roland <alerts@mail.therolandteam.com>");
  assert.equal(pond.replyTo, "mike@therolandteam.com");
  const none = resolveSender(null);
  assert.equal(none.fromName, "Mike Roland");
});

test("placeholder first names greet as Hi there, and real names are capitalized", async () => {
  const placeholders = [
    "",
    "   ",
    "No name",
    "No Name",
    "unknown",
    "Unknown",
    "N/A",
    "n/a",
    "Lead",
    "Buyer",
    "alex@example.com",
    "7025550100",
    "(702) 555-0100",
  ];
  for (const name of placeholders) {
    assert.equal(greetingFirstName(name), "there", name);
  }
  assert.equal(greetingFirstName("Alex"), "Alex");
  assert.equal(greetingFirstName("MARY"), "Mary");
  assert.equal(greetingFirstName("mary"), "Mary");
  assert.equal(greetingFirstName("mary-jane"), "Mary-Jane");
  assert.equal(greetingFirstName("o'neil"), "O'Neil");
  assert.equal(greetingFirstName("McDonald"), "McDonald");

  await withSecret(() => {
    const criteria = { cities: ["Henderson"], minPrice: 350_000, maxPrice: 750_000, source: "fallback" };
    const listings = selectListings(PREVIEW_LISTINGS, criteria, NOW);
    const sender = resolveSender(null);
    const links = buildTemplateLinks({ email: "alex@example.com", listings, criteria, now: NOW });
    assert.ok(links);
    const env = { POSTAL_ADDRESS: "PO Box 1, Las Vegas, NV 89101" };
    const missing = renderRuusterEmail({ firstName: "No name", listings, criteria, sender, links, env });
    assert.match(missing.html, /Hi there,/);
    assert.match(missing.text, /^Hi there,/);
    assert.doesNotMatch(missing.html, /Hi No name/i);
    assert.doesNotMatch(missing.subject, /No name/i);
    const shouted = renderRuusterEmail({ firstName: "MARY", listings, criteria, sender, links, env });
    assert.match(shouted.html, /Hi Mary,/);
    assert.match(shouted.text, /^Hi Mary,/);
    assert.doesNotMatch(shouted.html, /ruuster/i);
    assert.doesNotMatch(shouted.text, /ruuster/i);
  });
});

test("template matches the approved layout and stays clear of a street office address", async () => {
  await withSecret(() => {
    const criteria = { cities: ["Henderson"], minPrice: 350_000, maxPrice: 750_000, source: "fallback" };
    const listings = selectListings(PREVIEW_LISTINGS, criteria, NOW);
    const sender = resolveSender(null);
    const links = buildTemplateLinks({ email: "alex@example.com", listings, criteria, now: NOW });
    assert.ok(links);
    const rendered = renderRuusterEmail({
      firstName: "Alex",
      listings,
      criteria,
      sender,
      links,
      env: { POSTAL_ADDRESS: "PO Box 1, Las Vegas, NV 89101" },
    });
    assert.match(rendered.html, /The Roland Team/);
    assert.match(rendered.html, /Hi Alex/);
    assert.match(rendered.html, /just hit reply/);
    assert.match(rendered.html, /See all matching Henderson homes/);
    assert.match(rendered.html, /Thinking about selling\? Check your home value/);
    assert.match(rendered.html, /Not looking right now \(pause alerts\)/);
    assert.match(rendered.html, /NV License #S\.0177048/);
    assert.match(rendered.html, /The Roland Team \| LPT Realty/);
    assert.match(rendered.html, /PO Box 1, Las Vegas, NV 89101/);
    assert.match(rendered.html, /Unsubscribe/);
    assert.match(rendered.text, /View photos|therolandteam.com|\$525,000/);
    assert.doesNotMatch(rendered.html, /Pecos/i);
    assert.doesNotMatch(rendered.html, /\bbroker\b/i);
    assert.doesNotMatch(rendered.html, /\bowner\b/i);
    assert.doesNotMatch(rendered.text, /Pecos/i);
    assert.doesNotMatch(rendered.html, /ruuster/i);
    assert.doesNotMatch(rendered.text, /ruuster/i);
    assert.doesNotMatch(rendered.subject, /ruuster/i);
    assert.match(rendered.html, /\/api\/home-alerts\/go\?/);
    assert.match(rendered.html, /\/api\/home-alerts\/unsubscribe\?/);
    assert.doesNotMatch(rendered.html, /\/api\/ruuster\//);
    assert.doesNotMatch(rendered.text, /\/api\/ruuster\//);
    assert.match(rendered.subject, /Henderson/);
    assert.match(rendered.html, /Green Valley, Henderson/);
    assert.match(rendered.html, /Inspirada, Henderson/);
    assert.match(rendered.html, /Anthem, Henderson/);
    assert.match(rendered.text, /Green Valley, Henderson/);
  });
});

test("cadence is biweekly until a listing click, then weekly", () => {
  assert.equal(cadenceDays(false), 14);
  assert.equal(cadenceDays(true), 7);
  const last = new Date("2026-06-01T17:00:00Z");
  assert.equal(isDue(last, false, new Date("2026-06-10T17:00:00Z")), false);
  assert.equal(isDue(last, false, new Date("2026-06-15T17:00:00Z")), true);
  assert.equal(isDue(last, true, new Date("2026-06-08T17:00:00Z")), true);
});

test("action tokens seal with BUYER_LINK_SECRET and identity tokens stay separate", async () => {
  await withSecret(() => {
    const token = sealBuyerAction("alex@example.com", { action: "listing", listingId: "1000001", city: "Henderson", price: 525000 }, { now: NOW });
    assert.ok(token);
    const opened = openBuyerAction(token, { now: NOW });
    assert.equal(opened.email, "alex@example.com");
    assert.equal(opened.action, "listing");
    assert.equal(opened.listingId, "1000001");
    const identity = sealBuyerLink("alex@example.com", { now: NOW });
    assert.equal(openBuyerAction(identity, { now: NOW }), null);
    assert.equal(
      destinationFor(opened),
      `https://therolandteam.com/home/1000001?${UTM}`,
    );
  });
  const saved = process.env.BUYER_LINK_SECRET;
  delete process.env.BUYER_LINK_SECRET;
  try {
    assert.equal(sealBuyerAction("alex@example.com", { action: "pause" }), null);
  } finally {
    if (saved === undefined) delete process.env.BUYER_LINK_SECRET;
    else process.env.BUYER_LINK_SECRET = saved;
  }
});

test("scanner and prefetch clicks do not record engagement", async () => {
  assert.equal(isScannerUserAgent("Mozilla/5.0"), false);
  assert.equal(isScannerUserAgent("Proofpoint URL Defense"), true);
  assert.equal(
    shouldIgnoreEngagementClick({
      userAgent: "Mozilla/5.0",
      headers: headers({ purpose: "prefetch" }),
      now: NOW,
    }),
    true,
  );

  await withSecret(async () => {
    resetMemoryRuusterStore();
    const token = sealBuyerAction("alex@example.com", { action: "listing", listingId: "1000001", city: "Henderson", price: 525000 }, { now: NOW });
    await memoryRuusterStore.recordSend("alex@example.com", NOW);
    const scanner = await handleRuusterClick({
      token,
      userAgent: "curl/8.0",
      headers: headers(),
      deps: { store: memoryRuusterStore, now: new Date(NOW.getTime() + 60_000), getListing: async () => null, logEvent: async () => ({ ok: true }), alert: async () => ({ sent: false }) },
    });
    assert.equal(scanner.ok, true);
    assert.equal(scanner.recorded, false);
    let fubWrites = 0;
    const humanGet = await handleRuusterClick({
      token,
      userAgent: "Mozilla/5.0",
      headers: headers(),
      deps: {
        store: memoryRuusterStore,
        now: new Date(NOW.getTime() + 60_000),
        env: {},
        getListing: async () => null,
        logEvent: async () => {
          fubWrites += 1;
          return { ok: false, reason: "writes-disabled" };
        },
        alert: async () => ({ sent: false }),
      },
    });
    assert.equal(humanGet.landing, false);
    assert.equal(humanGet.recorded, true);
    assert.match(humanGet.destination, /utm_campaign=home-alerts/);
    const confirmed = await handleRuusterClick({
      token,
      userAgent: "Mozilla/5.0",
      headers: headers(),
      confirm: true,
      deps: {
        store: memoryRuusterStore,
        now: new Date(NOW.getTime() + 61_000),
        env: {},
        getListing: async () => null,
        logEvent: async () => {
          fubWrites += 1;
          return { ok: false, reason: "writes-disabled" };
        },
        alert: async () => ({ sent: false }),
      },
    });
    assert.equal(confirmed.recorded, true);
    const contact = await memoryRuusterStore.get("alex@example.com");
    assert.equal(contact.clickedListing, true);
    assert.equal(contact.clicks.length, 1);
    assert.equal(fubWrites, 1);
  });
});

test("pause and unsubscribe suppress immediately, and seller clicks stay gated", async () => {
  await withSecret(async () => {
    resetMemoryRuusterStore();
    const pause = sealBuyerAction("alex@example.com", { action: "pause" }, { now: NOW });
    const paused = await handleRuusterClick({
      token: pause,
      userAgent: "Mozilla/5.0",
      headers: headers(),
      deps: { store: memoryRuusterStore, now: NOW },
    });
    assert.equal(paused.recorded, true);
    assert.equal(await memoryRuusterStore.suppressionReason("alex@example.com"), "pause");

    resetMemoryRuusterStore();
    const seller = sealBuyerAction("seller@example.com", { action: "seller" }, { now: NOW });
    let alerts = 0;
    const confirmed = await handleRuusterClick({
      token: seller,
      userAgent: "Mozilla/5.0",
      headers: headers(),
      confirm: true,
      deps: {
        store: memoryRuusterStore,
        now: NOW,
        env: {},
        logEvent: async () => ({ ok: false, reason: "writes-disabled" }),
        alert: async () => {
          alerts += 1;
          return { sent: false, reason: "disabled" };
        },
      },
    });
    assert.equal(
      confirmed.destination,
      `https://home.therolandteam.com/home-value?${UTM}`,
    );
    assert.equal(alerts, 1);
  });
});

test("send stays fail-closed and a dry run never calls the mailer", async () => {
  resetMemoryRuusterStore();
  assert.equal(evaluateSendGate({ env: {}, exclusionsPopulated: true }).code, "flag-off");
  let mailed = 0;
  const savedSecret = process.env.BUYER_LINK_SECRET;
  process.env.BUYER_LINK_SECRET = SECRET;
  const people = [
    {
      id: "1",
      email: "buyer@example.com",
      firstName: "Alex",
      lastName: "Buyer",
      tags: ["Buyer"],
      stage: "Lead",
      cities: [],
      custom: {},
    },
    {
      id: "2",
      email: "closed@example.com",
      firstName: "Casey",
      lastName: "Closed",
      tags: ["Buyer"],
      stage: "Closed",
      cities: [],
      custom: {},
    },
    {
      id: "3",
      email: "agentloft@example.com",
      firstName: "Avery",
      lastName: "Alerts",
      tags: ["Buyer", "AgentLoft"],
      stage: "Lead",
      cities: [],
      custom: {},
    },
  ];
  const dry = await runRuusterSend({
    dryRun: true,
    deps: {
      env: { BUYER_LINK_SECRET: SECRET, POSTAL_ADDRESS: "PO Box 1, Las Vegas, NV 89101", RUUSTER_EXCLUSION_EMAILS: "keep@example.com" },
      now: NOW,
      store: memoryRuusterStore,
      people,
      getListings: async () => ({ listings: PREVIEW_LISTINGS, total: PREVIEW_LISTINGS.length, isSampleData: true }),
      lookupAgent: async () => null,
      sendMail: async () => {
        mailed += 1;
        return { ok: true };
      },
    },
  });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.wouldSend, 1);
  assert.equal(dry.skipped["excluded-stage"], 1);
  assert.equal(dry.skipped["agentloft-alerts"], 1);
  assert.equal(mailed, 0);

  resetMemoryRuusterStore();
  await memoryRuusterStore.upsertExclusions(["store-blocked@example.com"], "import");
  const fromStore = await runRuusterSend({
    dryRun: true,
    deps: {
      env: { BUYER_LINK_SECRET: SECRET, POSTAL_ADDRESS: "PO Box 1, Las Vegas, NV 89101" },
      now: NOW,
      store: memoryRuusterStore,
      people: [
        {
          id: "4",
          email: "store-blocked@example.com",
          firstName: "Sam",
          lastName: "Store",
          tags: ["Buyer"],
          stage: "Lead",
          cities: [],
          custom: {},
        },
        {
          id: "5",
          email: "open-buyer@example.com",
          firstName: "Omar",
          lastName: "Open",
          tags: ["Buyer"],
          stage: "Lead",
          cities: [],
          custom: {},
        },
      ],
      getListings: async () => ({ listings: PREVIEW_LISTINGS, total: PREVIEW_LISTINGS.length, isSampleData: true }),
      lookupAgent: async () => null,
      sendMail: async () => {
        mailed += 1;
        return { ok: true };
      },
    },
  });
  assert.equal(fromStore.wouldSend, 1);
  assert.equal(fromStore.skipped.excluded, 1);
  assert.equal(mailed, 0);

  const blocked = await runRuusterSend({
    dryRun: false,
    deps: {
      env: { BUYER_LINK_SECRET: SECRET, POSTAL_ADDRESS: "PO Box 1, Las Vegas, NV 89101", RUUSTER_EXCLUSION_EMAILS: "keep@example.com" },
      now: NOW,
      store: memoryRuusterStore,
      people,
      getListings: async () => ({ listings: PREVIEW_LISTINGS, total: 3, isSampleData: true }),
      sendMail: async () => {
        mailed += 1;
        return { ok: true };
      },
    },
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.gate, "flag-off");
  assert.equal(mailed, 0);
  if (savedSecret === undefined) delete process.env.BUYER_LINK_SECRET;
  else process.env.BUYER_LINK_SECRET = savedSecret;

  await withSecret(async () => {
    const preview = await renderPreview({
      listings: PREVIEW_LISTINGS,
      criteria: { cities: ["Henderson"], minPrice: 350_000, maxPrice: 750_000, source: "fallback" },
      now: NOW,
      env: { BUYER_LINK_SECRET: SECRET, POSTAL_ADDRESS: "PO Box 1, Las Vegas, NV 89101" },
    });
    assert.ok(!("error" in preview));
    assert.match(preview.rendered.html, /See all matching Henderson homes/);
    assert.match(preview.rendered.html, /Green Valley, Henderson/);
    assert.doesNotMatch(preview.rendered.html, /none, /);
    assert.doesNotMatch(preview.rendered.html, /ruuster/i);
    assert.doesNotMatch(preview.rendered.text, /ruuster/i);
  });
});

function assertHomeAlertsUtm(href) {
  const url = new URL(href);
  assert.equal(url.searchParams.get("utm_source"), "home-alerts");
  assert.equal(url.searchParams.get("utm_medium"), "email");
  assert.equal(url.searchParams.get("utm_campaign"), "home-alerts");
  assert.doesNotMatch(href, /ruuster/i);
}

test("outbound listing, search, and seller URLs carry HomeAlerts UTMs and keep existing query params", () => {
  const listing = listingUrl("1000001");
  assertHomeAlertsUtm(listing);
  assert.equal(new URL(listing).pathname, "/home/1000001");

  const henderson = searchUrl({ cities: ["Henderson"] });
  assertHomeAlertsUtm(henderson);
  assert.equal(new URL(henderson).pathname, "/henderson-nv-real-estate");

  const vegas = searchUrl({ cities: ["Las Vegas"] });
  assertHomeAlertsUtm(vegas);
  assert.equal(new URL(vegas).pathname, "/las-vegas-real-estate");

  const both = searchUrl({ cities: ["Henderson", "Las Vegas"] });
  assertHomeAlertsUtm(both);
  assert.equal(new URL(both).pathname, "/homes");

  const seller = sellerUrl();
  assertHomeAlertsUtm(seller);
  assert.equal(new URL(seller).origin, "https://home.therolandteam.com");
  assert.equal(new URL(seller).pathname, "/home-value");

  const preserved = withHomeAlertsUtm("https://therolandteam.com/home/1000001?foo=bar&city=Henderson");
  const preservedUrl = new URL(preserved);
  assert.equal(preservedUrl.searchParams.get("foo"), "bar");
  assert.equal(preservedUrl.searchParams.get("city"), "Henderson");
  assertHomeAlertsUtm(preserved);

  assert.equal(
    destinationFor({ action: "search", cities: ["Henderson"] }),
    henderson,
  );
  assert.equal(destinationFor({ action: "seller" }), seller);
});

test("email click and unsubscribe links use /api/home-alerts and never leak ruuster", async () => {
  await withSecret(() => {
    const criteria = { cities: ["Henderson"], minPrice: 350_000, maxPrice: 750_000, source: "fallback" };
    const listings = selectListings(PREVIEW_LISTINGS, criteria, NOW);
    const links = buildTemplateLinks({ email: "alex@example.com", listings, criteria, now: NOW });
    assert.ok(links);
    const listingHref = links.listing(listings[0]);
    for (const href of [listingHref, links.search, links.seller, links.pause, links.unsubscribe]) {
      assertHomeAlertsUtm(href);
      assert.match(href, /\/api\/home-alerts\//);
      assert.doesNotMatch(href, /\/api\/ruuster\//);
      assert.ok(new URL(href).searchParams.get("t"));
    }
    assert.match(listingHref, /\/api\/home-alerts\/go\?/);
    assert.match(links.unsubscribe, /\/api\/home-alerts\/unsubscribe\?/);
    const click = clickUrl("tok+en", { RUUSTER_BASE_URL: "https://home.therolandteam.com" });
    assert.equal(new URL(click).searchParams.get("t"), "tok+en");
    assertHomeAlertsUtm(click);
    const unsub = unsubscribeApiUrl("tok+en", { RUUSTER_BASE_URL: "https://home.therolandteam.com" });
    assert.equal(new URL(unsub).searchParams.get("t"), "tok+en");
    assertHomeAlertsUtm(unsub);
  });
});

test("landing, confirmation, and FUB click copy say HomeAlerts and never Ruuster", async () => {
  const landing = landingHtml(
    `https://therolandteam.com/home/1000001?${UTM}`,
    "abc",
  );
  assert.match(landing, /\/api\/home-alerts\/go/);
  assert.doesNotMatch(landing, /ruuster/i);
  assert.doesNotMatch(confirmationHtml("You are unsubscribed from these listing emails."), /ruuster/i);
  assert.doesNotMatch(confirmationHtml("Alerts are paused. You will not get more of these emails."), /ruuster/i);

  await withSecret(async () => {
    resetMemoryRuusterStore();
    const listingEvents = [];
    const listing = sealBuyerAction(
      "alex@example.com",
      { action: "listing", listingId: "1000001", city: "Henderson", price: 525000 },
      { now: NOW },
    );
    await handleRuusterClick({
      token: listing,
      userAgent: "Mozilla/5.0",
      headers: headers(),
      confirm: true,
      deps: {
        store: memoryRuusterStore,
        now: NOW,
        env: {},
        getListing: async () => null,
        logEvent: async (event) => {
          listingEvents.push(event);
          return { ok: true };
        },
        alert: async () => ({ sent: false }),
      },
    });
    assert.equal(listingEvents[0]?.message, "HomeAlerts listing click");
    assert.doesNotMatch(JSON.stringify(listingEvents), /ruuster/i);
    assertHomeAlertsUtm(listingEvents[0].listingUrl);

    const searchEvents = [];
    const search = sealBuyerAction(
      "alex@example.com",
      { action: "search", cities: ["Henderson"], city: "Henderson" },
      { now: NOW },
    );
    await handleRuusterClick({
      token: search,
      userAgent: "Mozilla/5.0",
      headers: headers(),
      confirm: true,
      deps: {
        store: memoryRuusterStore,
        now: NOW,
        env: {},
        getListing: async () => null,
        logEvent: async (event) => {
          searchEvents.push(event);
          return { ok: true };
        },
        alert: async () => ({ sent: false }),
      },
    });
    assert.equal(searchEvents[0]?.message, "HomeAlerts search click");
    assert.doesNotMatch(JSON.stringify(searchEvents), /ruuster/i);

    const sellerEvents = [];
    const sellerAlerts = [];
    const seller = sealBuyerAction("seller@example.com", { action: "seller" }, { now: NOW });
    await handleRuusterClick({
      token: seller,
      userAgent: "Mozilla/5.0",
      headers: headers(),
      confirm: true,
      deps: {
        store: memoryRuusterStore,
        now: NOW,
        env: {},
        logEvent: async (event) => {
          sellerEvents.push(event);
          return { ok: true };
        },
        alert: async (lead, opts) => {
          sellerAlerts.push({ lead, opts });
          return { sent: false, reason: "disabled" };
        },
      },
    });
    assert.equal(sellerEvents[0]?.message, "HomeAlerts seller hand-raise");
    assert.deepEqual(sellerAlerts[0]?.lead.tags, ["HomeAlerts Seller"]);
    assert.equal(sellerAlerts[0]?.lead.message, "Clicked “Thinking about selling?” in a HomeAlerts email.");
    assert.equal(sellerAlerts[0]?.opts.signal, "HomeAlerts seller hand-raise");
    assert.doesNotMatch(JSON.stringify({ sellerEvents, sellerAlerts }), /ruuster/i);
  });
});

test("Follow Up Boss events use HomeAlerts as the source", async () => {
  let posted = null;
  const result = await logFubEvent({
    email: "alex@example.com",
    type: "Visited Website",
    message: "HomeAlerts search click",
    env: { FUB_API_KEY: "test-key", ENGINE_FUB_WRITES_ENABLED: "true" },
    apiKey: "test-key",
    fetchImpl: async (_url, init) => {
      posted = JSON.parse(String(init?.body ?? "{}"));
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    },
  });
  assert.equal(result.ok, true);
  assert.equal(posted?.source, "HomeAlerts");
  assert.equal(posted?.message, "HomeAlerts search click");
  assert.doesNotMatch(JSON.stringify(posted), /ruuster/i);
});

test("HomeAlerts routes and Ruuster aliases handle clicks and unsubscribes", async () => {
  await withSecret(async () => {
    resetMemoryRuusterStore();
    const listing = sealBuyerAction("alex@example.com", {
      action: "listing",
      listingId: "1000001",
      city: "Henderson",
      price: 525000,
    });
    const listingGet = await homeAlertsGoGet(
      new Request(`https://home.therolandteam.com/api/home-alerts/go?t=${encodeURIComponent(listing)}`, {
        headers: { "user-agent": "Mozilla/5.0" },
      }),
    );
    assert.equal(listingGet.status, 302);
    const listingLocation = listingGet.headers.get("location") ?? "";
    assert.match(listingLocation, /utm_source=home-alerts/);
    assert.match(listingLocation, /utm_medium=email/);
    assert.match(listingLocation, /utm_campaign=home-alerts/);
    assert.match(listingLocation, /\/home\/example-1000001-/);
    assert.doesNotMatch(listingLocation, /ruuster/i);
    assert.equal((await memoryRuusterStore.get("alex@example.com"))?.clickedListing, true);

    const aliasGet = await ruusterGoGet(
      new Request(`https://home.therolandteam.com/api/ruuster/go?t=${encodeURIComponent(listing)}`, {
        headers: { "user-agent": "Mozilla/5.0" },
      }),
    );
    assert.equal(aliasGet.status, 302);
    const aliasLocation = aliasGet.headers.get("location") ?? "";
    assert.match(aliasLocation, /utm_source=home-alerts/);
    assert.doesNotMatch(aliasLocation, /ruuster/i);

    const confirmed = await homeAlertsGoPost(
      new Request("https://home.therolandteam.com/api/home-alerts/go", {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": "Mozilla/5.0" },
        body: JSON.stringify({ t: listing }),
      }),
    );
    assert.equal(confirmed.status, 200);
    const confirmedBody = await confirmed.json();
    assert.equal(confirmedBody.ok, true);
    assertHomeAlertsUtm(confirmedBody.destination);

    const aliasPost = await ruusterGoPost(
      new Request("https://home.therolandteam.com/api/ruuster/go", {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": "Mozilla/5.0" },
        body: JSON.stringify({ t: listing }),
      }),
    );
    assert.equal(aliasPost.status, 200);
    assert.equal((await aliasPost.json()).ok, true);

    resetMemoryRuusterStore();
    const unsub = sealBuyerAction("alex@example.com", { action: "unsubscribe" });
    const unsubGet = await homeAlertsUnsubGet(
      new Request(`https://home.therolandteam.com/api/home-alerts/unsubscribe?t=${encodeURIComponent(unsub)}`, {
        headers: { "user-agent": "Mozilla/5.0" },
      }),
    );
    assert.equal(unsubGet.status, 200);
    const unsubHtml = await unsubGet.text();
    assert.match(unsubHtml, /unsubscribed/i);
    assert.doesNotMatch(unsubHtml, /ruuster/i);
    assert.equal(await memoryRuusterStore.suppressionReason("alex@example.com"), "unsubscribe");

    resetMemoryRuusterStore();
    const aliasUnsub = await ruusterUnsubGet(
      new Request(`https://home.therolandteam.com/api/ruuster/unsubscribe?t=${encodeURIComponent(unsub)}`, {
        headers: { "user-agent": "Mozilla/5.0" },
      }),
    );
    assert.equal(aliasUnsub.status, 200);
    assert.doesNotMatch(await aliasUnsub.text(), /ruuster/i);

    const oneClick = await homeAlertsUnsubPost(
      new Request(`https://home.therolandteam.com/api/home-alerts/unsubscribe?t=${encodeURIComponent(unsub)}`, {
        method: "POST",
      }),
    );
    assert.equal(oneClick.status, 200);

    const aliasOneClick = await ruusterUnsubPost(
      new Request(`https://home.therolandteam.com/api/ruuster/unsubscribe?t=${encodeURIComponent(unsub)}`, {
        method: "POST",
      }),
    );
    assert.equal(aliasOneClick.status, 200);
  });
});

function eligibleBuyers(count) {
  return Array.from({ length: count }, (_, index) => ({
    id: index + 1,
    firstName: "Alex",
    emails: [{ value: `buyer${index + 1}@example.com` }],
    tags: ["Buyer"],
    stage: "Lead",
  }));
}

function pagedBuyerClient(people) {
  return {
    async getJson(requestPath) {
      const url = new URL(requestPath, "https://api.followupboss.com");
      const cursor = url.searchParams.get("next") ?? "";
      const start = cursor.startsWith("offset-") ? Number(cursor.slice("offset-".length)) : 0;
      const batch = people.slice(start, start + 100);
      const nextStart = start + batch.length;
      const more = nextStart < people.length;
      const next = more ? `offset-${nextStart}` : "";
      return {
        ok: true,
        status: 200,
        body: {
          people: batch,
          _metadata: more
            ? {
                next,
                nextLink: `https://api.followupboss.com/v1/people?limit=100&tags=Buyer,Buyer+Lead&next=${next}`,
              }
            : {},
        },
      };
    },
  };
}

async function withSendEnv(fn) {
  const savedSecret = process.env.BUYER_LINK_SECRET;
  process.env.BUYER_LINK_SECRET = SECRET;
  try {
    return await fn();
  } finally {
    if (savedSecret === undefined) delete process.env.BUYER_LINK_SECRET;
    else process.env.BUYER_LINK_SECRET = savedSecret;
  }
}

const SEND_ENV = {
  BUYER_LINK_SECRET: SECRET,
  POSTAL_ADDRESS: "PO Box 1, Las Vegas, NV 89101",
  RUUSTER_EXCLUSION_EMAILS: "keep@example.com",
  RUUSTER_SEND_ENABLED: "true",
  RUUSTER_BASE_URL: "https://home.therolandteam.com",
};

test("a live run mails the full remaining daily cap across pages", async () => {
  await withSendEnv(async () => {
    const people = [
      ...eligibleBuyers(40),
      ...Array.from({ length: 60 }, (_, index) => ({
        id: 1000 + index,
        firstName: "Closed",
        emails: [{ value: `closed${index}@example.com` }],
        tags: ["Buyer"],
        stage: "Closed",
      })),
      ...eligibleBuyers(80).map((person, index) => ({
        ...person,
        id: 2000 + index,
        emails: [{ value: `later${index + 1}@example.com` }],
      })),
    ];
    const listings = async () => ({ listings: PREVIEW_LISTINGS, total: PREVIEW_LISTINGS.length, isSampleData: true });

    resetMemoryRuusterStore();
    const first = [];
    const full = await runRuusterSend({
      dryRun: false,
      deps: {
        env: SEND_ENV,
        now: NOW,
        store: memoryRuusterStore,
        client: pagedBuyerClient(people),
        getListings: listings,
        lookupAgent: async () => null,
        sendMail: async (message) => {
          first.push(message.to);
          return { ok: true };
        },
      },
    });
    assert.equal(full.sent, 50);
    assert.equal(first.length, 50);
    assert.equal(new Set(first).size, 50);
    assert.ok(full.pages >= 2);

    resetMemoryRuusterStore();
    for (let i = 0; i < 10; i++) await memoryRuusterStore.recordSend(`already${i}@example.com`, NOW);
    const rest = [];
    const partial = await runRuusterSend({
      dryRun: false,
      deps: {
        env: SEND_ENV,
        now: NOW,
        store: memoryRuusterStore,
        client: pagedBuyerClient(people),
        getListings: listings,
        lookupAgent: async () => null,
        sendMail: async (message) => {
          rest.push(message.to);
          return { ok: true };
        },
      },
    });
    assert.equal(partial.sent, 40);
    assert.equal(rest.length, 40);

    resetMemoryRuusterStore();
    const dry = await runRuusterSend({
      dryRun: true,
      deps: {
        env: SEND_ENV,
        now: NOW,
        store: memoryRuusterStore,
        client: pagedBuyerClient(people),
        getListings: listings,
        lookupAgent: async () => null,
        sendMail: async () => {
          throw new Error("dry run mailed");
        },
      },
    });
    assert.equal(dry.sent, 0);
    assert.equal(dry.wouldSend, 50);
  });
});

test("a live send reads page 2 from a Follow Up Boss nextLink", async () => {
  resetMemoryRuusterStore();
  const savedSecret = process.env.BUYER_LINK_SECRET;
  process.env.BUYER_LINK_SECRET = SECRET;
  const mailed = [];
  const cursor = "eyJzaW5jZUlkIjoyfQ";
  const nextLink = `https://api.followupboss.com/v1/people?limit=100&tags=Buyer,Buyer+Lead&next=${cursor}`;
  try {
    const report = await runRuusterSend({
      dryRun: false,
      deps: {
        env: {
          BUYER_LINK_SECRET: SECRET,
          POSTAL_ADDRESS: "PO Box 1, Las Vegas, NV 89101",
          RUUSTER_EXCLUSION_EMAILS: "keep@example.com",
          RUUSTER_SEND_ENABLED: "true",
          RUUSTER_BASE_URL: "https://home.therolandteam.com",
        },
        now: NOW,
        store: memoryRuusterStore,
        client: {
          async getJson(requestPath) {
            if (requestPath === cursor) return { ok: false, status: 404, reason: "fub_404" };
            if (!requestPath.includes("next=")) {
              return {
                ok: true,
                status: 200,
                body: {
                  people: [
                    {
                      id: 1,
                      firstName: "Skip",
                      emails: [{ value: "closed@example.com" }],
                      tags: ["Buyer"],
                      stage: "Closed",
                    },
                  ],
                  _metadata: { next: cursor, nextLink },
                },
              };
            }
            return {
              ok: true,
              status: 200,
              body: {
                people: [
                  {
                    id: 2,
                    firstName: "Alex",
                    emails: [{ value: "page2@example.com" }],
                    tags: ["Buyer"],
                    stage: "Lead",
                  },
                ],
                _metadata: {},
              },
            };
          },
        },
        getListings: async () => ({ listings: PREVIEW_LISTINGS, total: PREVIEW_LISTINGS.length, isSampleData: true }),
        lookupAgent: async () => null,
        sendMail: async (message) => {
          mailed.push(message.to);
          return { ok: true };
        },
      },
    });
    assert.equal(report.ok, true);
    assert.equal(report.sent, 1);
    assert.equal(report.pages, 2);
    assert.equal(report.scanned, 2);
    assert.deepEqual(mailed, ["page2@example.com"]);
  } finally {
    if (savedSecret === undefined) delete process.env.BUYER_LINK_SECRET;
    else process.env.BUYER_LINK_SECRET = savedSecret;
  }
});

test("a live send uses HomeAlerts List-Unsubscribe links and never says Ruuster", async () => {
  resetMemoryRuusterStore();
  const savedSecret = process.env.BUYER_LINK_SECRET;
  process.env.BUYER_LINK_SECRET = SECRET;
  let captured = null;
  try {
    const report = await runRuusterSend({
      dryRun: false,
      deps: {
        env: {
          BUYER_LINK_SECRET: SECRET,
          POSTAL_ADDRESS: "PO Box 1, Las Vegas, NV 89101",
          RUUSTER_EXCLUSION_EMAILS: "keep@example.com",
          RUUSTER_SEND_ENABLED: "true",
          RUUSTER_BASE_URL: "https://home.therolandteam.com",
        },
        now: NOW,
        store: memoryRuusterStore,
        people: [
          {
            id: "1",
            email: "buyer@example.com",
            firstName: "Alex",
            lastName: "Buyer",
            tags: ["Buyer"],
            stage: "Lead",
            cities: [],
            custom: {},
          },
        ],
        getListings: async () => ({ listings: PREVIEW_LISTINGS, total: PREVIEW_LISTINGS.length, isSampleData: true }),
        lookupAgent: async () => null,
        sendMail: async (message) => {
          captured = message;
          return { ok: true };
        },
      },
    });
    assert.equal(report.ok, true);
    assert.equal(report.sent, 1);
    assert.ok(captured);
    assert.doesNotMatch(captured.html, /ruuster/i);
    assert.doesNotMatch(captured.text, /ruuster/i);
    assert.doesNotMatch(captured.subject, /ruuster/i);
    assert.doesNotMatch(captured.from, /ruuster/i);
    assert.match(captured.headers["List-Unsubscribe"], /\/api\/home-alerts\/unsubscribe\?/);
    assert.doesNotMatch(captured.headers["List-Unsubscribe"], /ruuster/i);
    const unsubMatch = captured.headers["List-Unsubscribe"].match(/<(https:[^>]+)>/);
    assert.ok(unsubMatch);
    assertHomeAlertsUtm(unsubMatch[1]);
  } finally {
    if (savedSecret === undefined) delete process.env.BUYER_LINK_SECRET;
    else process.env.BUYER_LINK_SECRET = savedSecret;
  }
});

test("listing MLS redirects are rewritten onto the slug URL with UTMs kept", async () => {
  const resolved = await resolveAgentLoftListingUrl("2843074", async () =>
    new Response(null, {
      status: 301,
      headers: { location: "/home/617-e-fairway-rd-henderson-nv-89015-249ea555" },
    }),
  );
  assert.equal(
    resolved,
    `https://therolandteam.com/home/617-e-fairway-rd-henderson-nv-89015-249ea555?${UTM}`,
  );

  const missing = await resolveAgentLoftListingUrl("1000001", async () => new Response("nope", { status: 404 }));
  assert.equal(missing, `https://therolandteam.com/homes?${UTM}`);
});

test("GA4 stays off without NEXT_PUBLIC_GA_MEASUREMENT_ID", () => {
  assert.equal(gaMeasurementId({}), null);
  assert.equal(gaMeasurementId({ NEXT_PUBLIC_GA_MEASUREMENT_ID: "not-a-ga-id" }), null);
  assert.equal(gaMeasurementId({ NEXT_PUBLIC_GA_MEASUREMENT_ID: "G-ZV0R2KV6JJ" }), "G-ZV0R2KV6JJ");
});

test("GA4 measurement id is read on the server and passed to the client", () => {
  // Next.js inlines only a direct process.env.NEXT_PUBLIC_* reference.
  // gaMeasurementId() reads through an env object, which is empty in the browser.
  const clientEnv = {};
  assert.equal(gaMeasurementId(clientEnv), null);

  const layout = readFileSync(new URL("../../src/app/layout.tsx", import.meta.url), "utf8");
  const client = readFileSync(new URL("../../src/components/GoogleAnalytics.tsx", import.meta.url), "utf8");
  assert.match(layout, /gaMeasurementId\(/);
  assert.match(layout, /measurementId=\{/);
  assert.match(client, /measurementId/);
  assert.doesNotMatch(client, /gaMeasurementId\(/);
  assert.doesNotMatch(client, /process\.env/);
  assert.doesNotMatch(client, /NEXT_PUBLIC_GA_MEASUREMENT_ID/);
});

await run();
