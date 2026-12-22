#!/usr/bin/env node
/**
 * Repliers client self-test. No network: fetch is stubbed.
 *
 *   npm run repliers:test
 */
import assert from "node:assert/strict";
import { extractClientIp, isPrivateIp, repliersForwardedForHeader } from "../../src/lib/idx/repliersHeaders.ts";
import { lastPageCount, pageNumFor, assertPageInRange } from "../../src/lib/idx/repliersClient.ts";
import { isPageNumError, isFieldsError } from "../../src/lib/idx/repliersErrors.ts";
import { repliersBackgroundApiKey, runAsBackgroundRepliers, runAsUserRepliers } from "../../src/lib/idx/repliersTraffic.ts";
import { repliersRequest } from "../../src/lib/idx/repliersClient.ts";
import { repliersProvider } from "../../src/lib/idx/repliers.ts";
import { listingGoneHtml } from "../../src/lib/idx/listingGoneHtml.ts";

const calls = [];
const originalFetch = globalThis.fetch;

function jsonResponse(status, body, headers = {}) {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function installFetch(handler) {
  calls.length = 0;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), headers: init?.headers ?? {}, method: init?.method ?? "GET" });
    return handler(String(url), init);
  };
}

function restoreFetch() {
  globalThis.fetch = originalFetch;
}

// --- IP extraction ---
assert.equal(
  extractClientIp({ "x-forwarded-for": "203.0.113.42, 10.0.0.1, 192.168.1.1" }),
  "203.0.113.42",
);
assert.equal(extractClientIp({ "x-forwarded-for": "10.0.0.8, 192.168.0.2" }), "");
assert.equal(extractClientIp({ "x-real-ip": "198.51.100.9" }), "198.51.100.9");
assert.equal(extractClientIp({ "x-forwarded-for": "::ffff:203.0.113.10" }), "203.0.113.10");
assert.equal(isPrivateIp("127.0.0.1"), true);
assert.deepEqual(repliersForwardedForHeader("203.0.113.42"), { "x-repliers-forwarded-for": "203.0.113.42" });
assert.deepEqual(repliersForwardedForHeader("127.0.0.1"), {});
assert.deepEqual(repliersForwardedForHeader(""), {});

// --- page math ---
assert.equal(lastPageCount(50, 24), 3);
assert.equal(lastPageCount(0, 24), 1);
assert.equal(lastPageCount(48, 24, 2), 2);
assert.equal(pageNumFor(0, 24), 1);
assert.equal(pageNumFor(48, 24), 3);
assert.equal(assertPageInRange(3, 3), true);
assert.equal(assertPageInRange(4, 3), false);
assert.equal(isPageNumError(400, 'pageNum cannot be greater than 210'), true);
assert.equal(isFieldsError(400, "fields is invalid"), true);
assert.equal(isFieldsError(400, "pageNum cannot be greater than 3"), false);

// --- background key fallback ---
const prevUser = process.env.REPLIERS_API_KEY;
const prevBg = process.env.REPLIERS_BACKGROUND_API_KEY;
process.env.REPLIERS_API_KEY = "visitor-key";
delete process.env.REPLIERS_BACKGROUND_API_KEY;
assert.equal(repliersBackgroundApiKey(), "visitor-key");
process.env.REPLIERS_BACKGROUND_API_KEY = "background-key";
assert.equal(repliersBackgroundApiKey(), "background-key");

// --- visitor vs background headers ---
installFetch(() => jsonResponse(200, { listings: [], count: 0, numPages: 1 }));
await runAsUserRepliers("203.0.113.42", () => repliersRequest("/listings?pageNum=1"));
assert.equal(calls[0].headers["x-repliers-forwarded-for"], "203.0.113.42");
assert.equal(calls[0].headers["REPLIERS-API-KEY"], "visitor-key");

installFetch(() => jsonResponse(200, { listings: [], count: 0 }));
await runAsBackgroundRepliers(() => repliersRequest("/listings?pageNum=1"));
assert.equal(calls[0].headers["x-repliers-forwarded-for"], undefined);
assert.equal(calls[0].headers["REPLIERS-API-KEY"], "background-key");

// --- 429 / 404 are not retried ---
installFetch(() => jsonResponse(429, "slow down", { "retry-after": "12" }));
const throttled = await runAsUserRepliers("203.0.113.42", () => repliersRequest("/listings/1"));
assert.equal(throttled.status, 429);
assert.equal(throttled.retryAfter, "12");
assert.equal(calls.length, 1);

installFetch(() => jsonResponse(404, "missing"));
const missing = await runAsUserRepliers("203.0.113.42", () => repliersRequest("/listings/2802266?boardId=193"));
assert.equal(missing.status, 404);
assert.equal(calls.length, 1);

// --- pagination: 50 results at 24/page → pages 1,2,3 then stop ---
function listingRow(n) {
  return {
    mlsNumber: String(1000 + n),
    status: "A",
    lastStatus: "New",
    listPrice: 500000,
    listDate: "2026-01-01",
    address: { streetNumber: String(n), streetName: "Main", city: "Las Vegas", state: "NV", zip: "89101" },
    details: { numBedrooms: 3, numBathrooms: 2, sqft: 1800, style: "Single Family Residence" },
    office: { brokerageName: "Test" },
    images: [],
  };
}

installFetch((url) => {
  const u = new URL(url);
  const pageNum = Number(u.searchParams.get("pageNum") || "1");
  const per = Number(u.searchParams.get("resultsPerPage") || "24");
  assert.ok(pageNum <= 3, `requested pageNum ${pageNum} past last page`);
  assert.equal(u.searchParams.get("city"), "Las Vegas");
  const start = (pageNum - 1) * per;
  const listings = [];
  for (let i = start; i < Math.min(50, start + per); i++) listings.push(listingRow(i));
  return jsonResponse(200, { page: pageNum, numPages: 3, pageSize: per, count: 50, listings });
});

await runAsUserRepliers("203.0.113.42", async () => {
  const p1 = await repliersProvider.getListings({ city: "Las Vegas", minPrice: 400000, limit: 24, offset: 0 });
  assert.equal(p1.total, 50);
  assert.equal(p1.listings.length, 24);

  const before = calls.length;
  const p2 = await repliersProvider.getListings({ city: "Las Vegas", minPrice: 400000, limit: 24, offset: 24 });
  assert.equal(p2.listings.length, 24);
  // page 2 learns the last page from page 1, then fetches page 2
  assert.ok(calls.length > before);

  const p3 = await repliersProvider.getListings({ city: "Las Vegas", minPrice: 400000, limit: 24, offset: 48 });
  assert.equal(p3.listings.length, 2);

  const pageNums = calls.map((c) => Number(new URL(c.url).searchParams.get("pageNum")));
  assert.ok(pageNums.every((n) => n >= 1 && n <= 3), `saw out-of-range pages: ${pageNums}`);

  const beforeOver = calls.length;
  const over = await repliersProvider.getListings({ city: "Las Vegas", minPrice: 400000, limit: 24, offset: 24 * 238 });
  assert.equal(over.listings.length, 0);
  assert.equal(over.total, 50);
  const overPages = calls.slice(beforeOver).map((c) => Number(new URL(c.url).searchParams.get("pageNum")));
  assert.deepEqual(overPages, [1], "out-of-range page must not be requested");
});

// --- pageNum 400 is not retried without fields ---
installFetch((url) => {
  const u = new URL(url);
  if (u.searchParams.get("pageNum") === "1") {
    return jsonResponse(200, { count: 10, numPages: 1, listings: [listingRow(1)] });
  }
  return jsonResponse(400, "pageNum cannot be greater than 1");
});
await runAsUserRepliers("203.0.113.42", async () => {
  calls.length = 0;
  // Direct page-1 path with a poisoned later page is covered above. Here a
  // fields request that 400s on pageNum must not fire a second bare request.
  const { repliersProvider: provider } = await import("../../src/lib/idx/repliers.ts");
  await provider.getListings({ city: "Las Vegas", limit: 24, offset: 0 });
});
const fielded = calls.filter((c) => new URL(c.url).searchParams.has("fields"));
const bare = calls.filter((c) => !new URL(c.url).searchParams.has("fields") && c.url.includes("/listings?"));
assert.equal(bare.length, 0, "must not duplicate a successful fields request without fields");
assert.ok(fielded.length >= 1);

// --- 410 page copy ---
const gone = listingGoneHtml();
assert.match(gone, /no longer available/i);
assert.match(gone, /href="\/"/);

restoreFetch();
if (prevUser === undefined) delete process.env.REPLIERS_API_KEY;
else process.env.REPLIERS_API_KEY = prevUser;
if (prevBg === undefined) delete process.env.REPLIERS_BACKGROUND_API_KEY;
else process.env.REPLIERS_BACKGROUND_API_KEY = prevBg;

console.log("repliers selftest: ok");
