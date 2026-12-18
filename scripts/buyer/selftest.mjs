#!/usr/bin/env node
/**
 * Buyer link sealing and the Follow Up Boss property mapper.
 * No network, no Follow Up Boss, no email.
 *
 *   npm run buyer:test
 */
import assert from "node:assert/strict";
import {
  DEFAULT_BUYER_LINK_TTL_SECONDS,
  buyerLinkConfigured,
  openBuyerLink,
  requireBuyerLinkSecret,
  sealBuyerLink,
} from "../../src/lib/buyer/link.ts";
import { toFubProperty } from "../../src/lib/buyer/fubProperty.ts";

const SECRET = "buyer-link-test-secret";
const OTHER = "a-different-buyer-secret";
const EMAIL = "person@example.com";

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

async function withSecret(value, fn) {
  const savedBuyer = process.env.BUYER_LINK_SECRET;
  const savedCron = process.env.CRON_SECRET;
  try {
    if (value === undefined) delete process.env.BUYER_LINK_SECRET;
    else process.env.BUYER_LINK_SECRET = value;
    return await fn();
  } finally {
    if (savedBuyer === undefined) delete process.env.BUYER_LINK_SECRET;
    else process.env.BUYER_LINK_SECRET = savedBuyer;
    if (savedCron === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = savedCron;
  }
}

test("fails closed without BUYER_LINK_SECRET, even when CRON_SECRET is set", async () => {
  await withSecret(undefined, async () => {
    process.env.CRON_SECRET = OTHER;
    assert.equal(buyerLinkConfigured(), false);
    assert.equal(sealBuyerLink(EMAIL), null);
    assert.equal(openBuyerLink("aaaa"), null);
    assert.throws(() => requireBuyerLinkSecret(), /BUYER_LINK_SECRET/);
  });
});

test("a short or blank secret is the same as missing", async () => {
  await withSecret("   ", () => {
    assert.equal(buyerLinkConfigured(), false);
    assert.equal(sealBuyerLink(EMAIL), null);
  });
  await withSecret("too-short", () => {
    assert.equal(buyerLinkConfigured(), false);
    assert.equal(sealBuyerLink(EMAIL), null);
  });
});

test("round-trip seals and opens the same address", async () => {
  await withSecret(SECRET, () => {
    const now = new Date("2026-06-01T00:00:00Z");
    const token = sealBuyerLink(`  ${EMAIL.toUpperCase()}  `, { now });
    assert.equal(typeof token, "string");
    assert.ok(!token.includes(EMAIL));
    assert.ok(!token.includes("@"));
    const opened = openBuyerLink(token, { now });
    assert.equal(opened.email, EMAIL);
    assert.equal(opened.exp, Math.floor(now.getTime() / 1000) + DEFAULT_BUYER_LINK_TTL_SECONDS);
  });
});

test("a tampered token does not open", async () => {
  await withSecret(SECRET, () => {
    const now = new Date("2026-06-01T00:00:00Z");
    const token = sealBuyerLink(EMAIL, { now });
    const bytes = Buffer.from(token, "base64url");
    bytes[bytes.length - 1] ^= 0xff;
    const flipped = bytes.toString("base64url");
    assert.equal(openBuyerLink(flipped, { now }), null);
    assert.equal(openBuyerLink(token.slice(0, -2) + (token.endsWith("a") ? "b" : "a"), { now }), null);
    assert.equal(openBuyerLink("not-a-token", { now }), null);
    assert.equal(openBuyerLink("", { now }), null);
  });
});

test("a token sealed with one secret does not open with another", async () => {
  const now = new Date("2026-06-01T00:00:00Z");
  let token;
  await withSecret(SECRET, () => {
    token = sealBuyerLink(EMAIL, { now });
  });
  await withSecret(OTHER, () => {
    assert.equal(openBuyerLink(token, { now }), null);
  });
});

test("an expired token does not open, and a zero lifetime is not minted", async () => {
  await withSecret(SECRET, () => {
    const now = new Date("2026-06-01T00:00:00Z");
    const token = sealBuyerLink(EMAIL, { now, ttlSeconds: 10 });
    assert.ok(openBuyerLink(token, { now: new Date(now.getTime() + 9_000) }));
    assert.equal(openBuyerLink(token, { now: new Date(now.getTime() + 10_000) }), null);
    assert.equal(sealBuyerLink(EMAIL, { now, ttlSeconds: 0 }), null);
    assert.equal(sealBuyerLink(EMAIL, { now, ttlSeconds: -5 }), null);
    assert.equal(sealBuyerLink("not-an-email", { now }), null);
  });
});

test("CRON_SECRET is not a substitute after the dedicated secret is removed", async () => {
  const now = new Date("2026-06-01T00:00:00Z");
  let token;
  await withSecret(SECRET, () => {
    process.env.CRON_SECRET = OTHER;
    token = sealBuyerLink(EMAIL, { now });
    assert.ok(openBuyerLink(token, { now }));
  });
  await withSecret(undefined, () => {
    process.env.CRON_SECRET = SECRET;
    assert.equal(openBuyerLink(token, { now }), null);
  });
});

test("toFubProperty maps listing fields and does not call the network", () => {
  const listing = {
    id: "id-1",
    mlsNumber: "MLS-1",
    status: "Active",
    listPrice: 500000,
    address: { line1: "line-1", city: "Henderson", state: "NV", postalCode: "89052" },
    beds: 3,
    baths: 2,
    sqft: 1800,
    lotAcres: 0.2,
    propertyType: "Single Family",
    description: "",
    photos: [],
    listedDate: "2026-01-01",
    listingOffice: "Example Office",
  };
  assert.deepEqual(toFubProperty(listing, "https://example.com/listings/id-1"), {
    street: "line-1",
    city: "Henderson",
    state: "NV",
    code: "89052",
    mlsNumber: "MLS-1",
    price: 500000,
    forRent: false,
    url: "https://example.com/listings/id-1",
    bedrooms: 3,
    bathrooms: 2,
    area: 1800,
    lot: 0.2,
    type: "Single Family",
  });
});

await run();
