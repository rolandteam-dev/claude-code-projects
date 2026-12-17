#!/usr/bin/env node
/**
 * Referral Watch self-test. No database and no live MLS.
 *
 *   npm run referral-watch:test
 */
import assert from "node:assert/strict";
import { formerAgents } from "../../src/content/formerAgents.ts";
import { formerDepartures } from "../../src/content/formerDepartures.ts";
import { agentsByRole } from "../../src/lib/idx/closings.ts";
import { formerAgentMatch } from "../../src/lib/idx/referral.ts";
import { fubPersonUrl, renderReferralWatchBlock } from "../../src/lib/referralWatch/email.ts";
import { referralAlertsRequest } from "../../src/lib/referralWatch/http.ts";
import {
  alertDedupeKey,
  alertsForEmail,
  applyUpsert,
  buildDatedMatcher,
  classifyAuditRow,
  dealIsAfterDeparture,
  legacyListAgentCount,
  listingSideMlsMatches,
  mergeStatus,
  normalizeAddress,
  parseAlertBody,
  suppressionSet,
} from "../../src/lib/referralWatch/model.ts";
import { buildReferralReport } from "../../src/lib/referralWatch/report.ts";
import { renderSegmentWatchEmail } from "../../src/lib/reports/daily.ts";

let passed = 0;
const pending = [];
function test(name, fn) {
  pending.push(
    Promise.resolve()
      .then(fn)
      .then(() => {
        passed += 1;
      })
      .catch((error) => {
        console.error(`FAIL ${name}\n`, error);
        process.exitCode = 1;
      }),
  );
}

function memoryStore(seed = []) {
  const rows = new Map(seed.map((row) => [row.dedupeKey, row]));
  return {
    rows,
    async getByKey(key) {
      return rows.get(key) ?? null;
    },
    async save(row) {
      rows.set(row.dedupeKey, row);
    },
    async listOpen() {
      return [...rows.values()].filter((row) => row.status === "open");
    },
  };
}

function request(method, token, body) {
  return new Request("https://home.therolandteam.com/api/referral-watch/alerts", {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const sample = {
  agentName: "Amber Holliday",
  address: "594 Juniper Rock Ave #59",
  city: "North Las Vegas",
  zip: "89081",
  mlsId: "2640672",
  side: "buy",
  closeDate: "2025-01-23",
  clientName: "Jhomar Nato",
  fubPersonId: "63022",
  fubName: "Jhomar Nato",
  fubSource: "Zillow Preferred",
  confidence: "Strong",
  evidence: "FUB created before departure",
  status: "open",
};

test("auth rejects every request when the token is unset", async () => {
  const store = memoryStore();
  const res = await referralAlertsRequest(request("POST", "anything", sample), { store, env: {} });
  assert.equal(res.status, 503);
  const get = await referralAlertsRequest(request("GET", "anything"), { store, env: {} });
  assert.equal(get.status, 503);
});

test("a store failure is a 503 and does not claim the write succeeded", async () => {
  const env = { REFERRAL_WATCH_INGEST_TOKEN: "secret-token" };
  const store = {
    async getByKey() {
      throw new Error("connection refused postgres://user:secret@db");
    },
    async save() {
      throw new Error("nope");
    },
    async listOpen() {
      throw new Error("nope");
    },
  };
  const post = await referralAlertsRequest(request("POST", "secret-token", sample), { store, env });
  assert.equal(post.status, 503);
  const body = await post.json();
  assert.equal(body.error, "store unavailable");
  assert.equal(JSON.stringify(body).includes("secret@db"), false);
  const get = await referralAlertsRequest(request("GET", "secret-token"), { store, env });
  assert.equal(get.status, 503);
});

test("auth rejects a bad bearer token and accepts the configured one", async () => {
  const store = memoryStore();
  const env = { REFERRAL_WATCH_INGEST_TOKEN: "secret-token" };
  const denied = await referralAlertsRequest(request("POST", "nope", sample), { store, env });
  assert.equal(denied.status, 401);
  const missing = await referralAlertsRequest(request("GET", ""), { store, env });
  assert.equal(missing.status, 401);
  const ok = await referralAlertsRequest(request("POST", "secret-token", sample), {
    store,
    env,
    now: () => "2026-12-08T12:00:00.000Z",
  });
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.equal(body.upserted, 1);
  assert.equal(body.results[0].created, true);
  assert.equal(body.results[0].dedupeKey, "mls:2640672");
});

test("re-posting the same mls id updates the row and does not duplicate it", async () => {
  const store = memoryStore();
  const env = { REFERRAL_WATCH_INGEST_TOKEN: "secret-token" };
  const now = "2026-12-08T12:00:00.000Z";
  await referralAlertsRequest(request("POST", "secret-token", sample), { store, env, now: () => now });
  const again = await referralAlertsRequest(
    request("POST", "secret-token", [{ ...sample, confidence: "Medium", clientName: "Updated Client" }]),
    { store, env, now: () => "2026-12-08T13:00:00.000Z" },
  );
  const body = await again.json();
  assert.equal(body.results[0].created, false);
  assert.equal(store.rows.size, 1);
  const row = store.rows.get("mls:2640672");
  assert.equal(row.confidence, "Medium");
  assert.equal(row.clientName, "Updated Client");
  assert.equal(row.createdAt, now);
});

test("a paid row is not reopened and does not email", async () => {
  const store = memoryStore();
  const env = { REFERRAL_WATCH_INGEST_TOKEN: "secret-token" };
  await referralAlertsRequest(request("POST", "secret-token", { ...sample, status: "paid" }), {
    store,
    env,
    now: () => "2026-12-08T12:00:00.000Z",
  });
  await referralAlertsRequest(request("POST", "secret-token", { ...sample, status: "open", confidence: "Strong" }), {
    store,
    env,
    now: () => "2026-12-08T13:00:00.000Z",
  });
  const row = store.rows.get("mls:2640672");
  assert.equal(row.status, "paid");
  assert.equal(row.confidence, "Strong");
  const listed = await referralAlertsRequest(request("GET", "secret-token"), { store, env });
  const body = await listed.json();
  assert.equal(body.count, 0);
  assert.deepEqual(alertsForEmail([row]), []);
});

test("resolved is stored as paid, and dismissed stays closed", () => {
  assert.equal(mergeStatus(null, "open"), "open");
  const paid = parseAlertBody({ ...sample, status: "resolved" })[0];
  assert.equal(paid.status, "paid");
  const row = applyUpsert(null, paid, "2026-12-08T12:00:00.000Z");
  const reopened = applyUpsert(row, { ...paid, status: "open" }, "2026-12-08T13:00:00.000Z");
  assert.equal(reopened.status, "paid");
  const dismissed = applyUpsert(row, { ...paid, status: "dismissed" }, "2026-12-08T13:00:00.000Z");
  assert.equal(dismissed.status, "dismissed");
});

test("dedupe key prefers mls id, otherwise normalized address plus close date", () => {
  assert.equal(alertDedupeKey({ mlsId: "2640672", address: "other", closeDate: "2020-01-01" }), "mls:2640672");
  assert.equal(normalizeAddress("594 Juniper Rock Ave #59"), normalizeAddress("594  juniper rock ave 59"));
  assert.equal(
    alertDedupeKey({ address: "128 Pollentia Ave", closeDate: "2/2/2026" }),
    alertDedupeKey({ address: "128 pollentia ave", closeDate: "2026-02-02" }),
  );
});

test("audit filter keeps strong review rows open and the three streets paid", () => {
  assert.deepEqual(
    classifyAuditRow({ address: "594 Juniper Rock Ave #59", confidence: "STRONG", reviewFlag: "Review" }),
    { action: "upsert", status: "open" },
  );
  assert.deepEqual(classifyAuditRow({ address: "128 Pollentia Ave", confidence: "STRONG", reviewFlag: "" }), {
    action: "upsert",
    status: "paid",
  });
  assert.equal(classifyAuditRow({ address: "6117 Musas Garden St", confidence: "WEAK", reviewFlag: "Review" }).status, "paid");
  assert.equal(
    classifyAuditRow({ address: "4121 Story Rock St", confidence: "STRONG", reviewFlag: "Review" }).status,
    "paid",
  );
  assert.equal(classifyAuditRow({ address: "1 Main St", confidence: "MODERATE", reviewFlag: "Review" }).action, "skip");
  assert.equal(classifyAuditRow({ address: "1 Main St", confidence: "STRONG", reviewFlag: "" }).action, "skip");
});

test("departure gate is strict and accepts either close or contract date", () => {
  assert.equal(dealIsAfterDeparture({ departedAt: "2025-01-12", closeDate: "2025-01-13" }), true);
  assert.equal(dealIsAfterDeparture({ departedAt: "2025-01-12", closeDate: "2025-01-12" }), false);
  assert.equal(dealIsAfterDeparture({ departedAt: "2025-01-12", closeDate: "2024-12-01" }), false);
  assert.equal(
    dealIsAfterDeparture({ departedAt: "2025-01-12", closeDate: "2024-12-01", contractDate: "2025-02-01" }),
    true,
  );
  assert.equal(dealIsAfterDeparture({ departedAt: null, closeDate: "2026-01-01" }), false);
  assert.equal(dealIsAfterDeparture({ departedAt: "2025-01-12" }), false);
});

test("MLS name match is listing side only and drops properties we already ingested", () => {
  const roster = [{ name: "Amber Holliday", departedAt: "2024-10-22" }];
  const match = buildDatedMatcher(roster);
  const base = {
    mlsNumber: "111",
    address: "10 Sample St",
    city: "Las Vegas",
    zip: "89101",
    closeDate: "2025-03-01",
    listAgent: "Someone Else",
    buyerAgent: "Amber Holliday",
  };
  assert.deepEqual(listingSideMlsMatches([base], match, new Set()), []);
  const listing = { ...base, mlsNumber: "222", listAgent: "Amber Holliday", buyerAgent: "" };
  assert.equal(listingSideMlsMatches([listing], match, new Set()).length, 1);
  assert.equal(listingSideMlsMatches([listing], match, new Set())[0].label, "MLS name match");
  const before = { ...listing, closeDate: "2024-01-01", contractDate: "2023-12-01" };
  assert.deepEqual(listingSideMlsMatches([before], match, new Set()), []);
  const suppressed = suppressionSet([{ mlsId: "222", address: "999 Other St" }]);
  assert.deepEqual(listingSideMlsMatches([listing], match, suppressed), []);
  const byStreet = suppressionSet([{ address: "10 Sample St" }]);
  assert.deepEqual(listingSideMlsMatches([{ ...listing, mlsNumber: "333" }], match, byStreet), []);
});

test("roster dates use the earliest deactivation and skip Molly", () => {
  assert.equal(formerDepartures.length, 95);
  assert.equal(formerDepartures.filter((row) => row.excluded).length, 1);
  assert.equal(formerAgents.includes("Molly Roland"), false);
  assert.equal(formerAgentMatch("Molly Roland"), null);
  assert.equal(formerAgentMatch("Amber Holliday"), "Amber Holliday");
  const match = buildDatedMatcher(formerDepartures.filter((row) => !row.excluded));
  assert.equal(match("Molly Roland"), null);
  assert.equal(match("Aaron Mazza").departedAt, "2025-01-12");
  assert.equal(match("Brandon Mindaros").departedAt, "2023-05-09");
  assert.equal(match("jaime"), null);
});

test("Repliers agent role: position is not a side, an explicit buyer role is", () => {
  const documented = agentsByRole({
    agents: [{ name: "John Smith", position: "Salesperson" }],
  });
  assert.equal(documented.listing, "John Smith");
  assert.equal(documented.buyer, "");
  const sided = agentsByRole({
    agents: [
      { name: "Listing Agent", role: "Listing" },
      { name: "Buyer Agent", role: "Buyer" },
    ],
  });
  assert.equal(sided.listing, "Listing Agent");
  assert.equal(sided.buyer, "Buyer Agent");
});

function stored(partial) {
  const input = parseAlertBody({ ...sample, ...partial })[0];
  return applyUpsert(null, input, "2026-12-08T12:00:00.000Z");
}

test("email leads with ingested findings and keeps MLS matches secondary", () => {
  const open = stored({ mlsId: "1", address: "1 Open St", confidence: "Strong", fubPersonId: "63022" });
  const paid = stored({
    mlsId: "2",
    address: "128 Pollentia Ave",
    status: "paid",
    clientName: "Paid Client Secret",
    agentName: "William Crawford",
  });
  const report = buildReferralReport({
    autoEnabled: true,
    alerts: [open, paid],
    propertyRefs: [open, paid],
    solds: [
      {
        mlsNumber: "2",
        address: "128 Pollentia Ave",
        city: "North Las Vegas",
        zip: "89081",
        closeDate: "2026-02-02",
        listAgent: "William Crawford",
        buyerAgent: "Amber Holliday",
      },
      {
        mlsNumber: "9",
        address: "9 Listing St",
        city: "Henderson",
        zip: "89011",
        closeDate: "2026-03-01",
        listAgent: "Amber Holliday",
        buyerAgent: "",
      },
    ],
    listings: [],
    matchName: (name) => (name.includes("Amber") || name.includes("William") ? name : null),
    roster: [
      { name: "Amber Holliday", departedAt: "2024-10-22" },
      { name: "William Crawford", departedAt: "2024-01-01" },
    ],
  });
  assert.equal(report.ingested.length, 1);
  assert.equal(report.openCount, 1);
  assert.equal(report.mlsListing.length, 1);
  assert.equal(report.mlsListing[0].address, "9 Listing St");
  assert.equal(report.cardCount, 2);

  const html = renderReferralWatchBlock({
    href: "https://home.therolandteam.com/admin/referral-watch",
    cardCount: report.cardCount,
    openCount: report.openCount,
    ingested: report.ingested,
    mlsListing: report.mlsListing,
    fubSubdomain: "therolandteam1",
  });
  assert.ok(html.includes(fubPersonUrl("63022")));
  assert.ok(html.includes("Strong"));
  assert.ok(html.includes("1 Open St"));
  assert.ok(html.indexOf("Referral findings") < html.indexOf("Also seen in MLS (listing side)"));
  assert.ok(html.includes("MLS name match"));
  assert.ok(html.includes("/admin/referral-watch"));
  assert.equal(html.toLowerCase().includes("company lead not paid out"), false);
  assert.equal(html.includes("Paid Client Secret"), false);
  assert.equal(html.includes("128 Pollentia"), false);
});

test("auto flag off keeps the ungated list-agent count and hides the MLS list", () => {
  const ingested = stored({ mlsId: "5", address: "5 Dup St" });
  const solds = [
    {
      mlsNumber: "5",
      address: "5 Dup St",
      city: "Las Vegas",
      zip: "89101",
      closeDate: "2026-01-01",
      listAgent: "Amber Holliday",
    },
    {
      mlsNumber: "6",
      address: "6 Other St",
      city: "Las Vegas",
      zip: "89101",
      closeDate: "2020-01-01",
      listAgent: "Amber Holliday",
    },
  ];
  const report = buildReferralReport({
    autoEnabled: false,
    alerts: [ingested],
    propertyRefs: [ingested],
    solds,
    listings: [{ mlsNumber: "7", address: "7 New St", listAgent: "Amber Holliday" }],
    matchName: (name) => (name.includes("Amber") ? "Amber Holliday" : null),
    roster: [{ name: "Amber Holliday", departedAt: "2024-10-22" }],
  });
  assert.deepEqual(report.mlsListing, []);
  assert.equal(report.ingested.length, 1);
  // Dup St is ingested, so the ungated count is the other sold plus the new listing.
  assert.equal(
    legacyListAgentCount(solds, (name) => (name.includes("Amber") ? "Amber" : null), suppressionSet([ingested])),
    1,
  );
  assert.equal(report.cardCount, 3);
  assert.equal(report.legacyNameMatches.length, 2);
  assert.deepEqual(
    report.legacyNameMatches.map((row) => row.address).sort(),
    ["6 Other St", "7 New St"],
  );
  const listed = renderReferralWatchBlock({
    href: "https://home.therolandteam.com/admin/referral-watch",
    cardCount: report.cardCount,
    openCount: report.openCount,
    ingested: report.ingested,
    mlsListing: report.mlsListing,
    legacyNameMatches: report.legacyNameMatches,
  });
  assert.match(listed, />3 new</);
  assert.match(listed, /6 Other St/);
  assert.match(listed, /7 New St/);
  assert.match(listed, /List-agent name match/);
  assert.equal(listed.includes("No new referral findings"), false);
  assert.equal(listed.toLowerCase().includes("company lead not paid out"), false);
});

test("header count matches the body when the only new item is a list-agent name match", () => {
  const report = buildReferralReport({
    autoEnabled: false,
    alerts: [],
    propertyRefs: [],
    solds: [
      {
        mlsNumber: "17",
        address: "17 Quiet St",
        city: "Henderson",
        zip: "89012",
        closeDate: "2026-12-16",
        listAgent: "Amber Holliday",
      },
    ],
    listings: [],
    matchName: (name) => (name.includes("Amber") ? "Amber Holliday" : null),
    roster: [],
  });
  assert.equal(report.ingested.length, 0);
  assert.equal(report.cardCount, 1);
  assert.equal(report.legacyNameMatches.length, 1);
  const html = renderReferralWatchBlock({
    href: "https://home.therolandteam.com/admin/referral-watch",
    cardCount: report.cardCount,
    openCount: report.openCount,
    ingested: report.ingested,
    mlsListing: report.mlsListing,
    legacyNameMatches: report.legacyNameMatches,
  });
  assert.match(html, />1 new</);
  assert.match(html, /17 Quiet St/);
  assert.match(html, /Amber Holliday/);
  assert.equal(html.includes("No new referral findings"), false);
});

test("no new referral findings only when the header is also zero", () => {
  const html = renderReferralWatchBlock({
    href: "https://home.therolandteam.com/admin/referral-watch",
    cardCount: 0,
    openCount: 4,
    ingested: [],
    mlsListing: [],
    legacyNameMatches: [],
  });
  assert.match(html, />0 new</);
  assert.match(html, /No new referral findings since the last email/);
});

test("MLS-only rows keep the header and do not say there are no findings", () => {
  const report = buildReferralReport({
    autoEnabled: true,
    alerts: [],
    propertyRefs: [],
    solds: [
      {
        mlsNumber: "9",
        address: "9 Listing St",
        city: "Henderson",
        zip: "89011",
        closeDate: "2026-03-01",
        listAgent: "Amber Holliday",
      },
    ],
    listings: [],
    matchName: () => null,
    roster: [{ name: "Amber Holliday", departedAt: "2024-10-22" }],
  });
  assert.equal(report.ingested.length, 0);
  assert.equal(report.mlsListing.length, 1);
  assert.equal(report.cardCount, 1);
  assert.equal(report.legacyNameMatches.length, 0);
  const html = renderReferralWatchBlock({
    href: "https://home.therolandteam.com/admin/referral-watch",
    cardCount: report.cardCount,
    openCount: 0,
    ingested: report.ingested,
    mlsListing: report.mlsListing,
    legacyNameMatches: report.legacyNameMatches,
  });
  assert.match(html, />1 new</);
  assert.match(html, /9 Listing St/);
  assert.equal(html.includes("No new referral findings"), false);
});

test("segment email points Referral watch at its own admin page", () => {
  const emptyReferral = {
    autoEnabled: false,
    cardCount: 0,
    openCount: 4,
    ingested: [],
    mlsListing: [],
    emailedKeys: [],
  };
  const html = renderSegmentWatchEmail({
    lookbackDays: 45,
    newListings: [],
    newSolds: [],
    newExpired: [],
    matchFormer: () => null,
    referral: emptyReferral,
    pulled: { listings: 0, solds: 0, expired: 0 },
    matched: { listings: 0, solds: 0, expired: 0 },
  });
  const referralAt = html.indexOf("Referral watch");
  const hrefAt = html.indexOf("/admin/referral-watch");
  assert.ok(referralAt > 0);
  assert.ok(hrefAt > 0 && hrefAt < referralAt);
  assert.ok(html.includes("4 still open"));
  assert.equal(html.toLowerCase().includes("company lead not paid out"), false);
});

await Promise.all(pending);
if (process.exitCode) {
  console.error("referral-watch self-test failed");
} else {
  console.log(`ok ${passed} referral-watch tests`);
}
