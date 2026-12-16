#!/usr/bin/env node
/**
 * Address matching for the daily reports. No network, no database.
 *
 *   npm run address-match:test
 *
 * Covers direction, unit, spacing, ZIP recovery, every street on a contact,
 * and out-of-state rows. The dry-run roster check lives in segment-watch-links.
 */
import assert from "node:assert/strict";
import { isEligible } from "../../src/lib/homeowners/eligibility.ts";
import { personForStore, personToHomeowner } from "../../src/lib/homeowners/fubMap.ts";
import {
  formatStreetLine,
  indexMatchRows,
  lookupMatch,
  matchKeys,
  recoverZip,
} from "../../src/lib/idx/addressMatch.ts";
import { mlsErrorSnippet } from "../../src/lib/idx/mlsHttp.ts";

let passed = 0;
const tests = [];
function test(name, fn) {
  tests.push(
    Promise.resolve()
      .then(fn)
      .then(() => {
        passed++;
        console.log(`ok  ${name}`);
      }),
  );
}

const ZIP = "89130";

function row(partial) {
  return {
    token: partial.token,
    firstName: partial.firstName ?? "Ada",
    lastName: partial.lastName ?? "Owner",
    email: partial.email ?? "ada@example-home.com",
    fubPersonId: partial.fubPersonId,
    address: partial.address ?? "",
    city: partial.city ?? "Las Vegas",
    state: partial.state ?? "NV",
    zip: partial.zip ?? "",
    addresses: partial.addresses,
  };
}

test("MLS line includes direction, suffix, and unit", () => {
  const line = formatStreetLine({
    streetNumber: "4131",
    streetDirection: "North",
    streetName: "Lamont",
    streetSuffix: "Street",
    unitNumber: "4",
  });
  assert.equal(line, "4131 North Lamont Street #4");
});

test("North Lamont matches N Lamont and the website line", () => {
  const mls = formatStreetLine({
    streetNumber: "4131",
    streetDirection: "North",
    streetName: "Lamont",
    streetSuffix: "Street",
  });
  assert.equal(mls, "4131 North Lamont Street");
  const index = indexMatchRows([
    row({ token: "pam", firstName: "Pamela", lastName: "Persaud", address: "4131 N Lamont St", zip: ZIP }),
  ]);
  const hit = lookupMatch(index, mls, ZIP, "Las Vegas");
  assert.equal(hit?.lastName, "Persaud");
  assert.equal(lookupMatch(index, "4131 Lamont Street", ZIP)?.token, undefined);
});

test("spacing fallback matches Stone Heather and Stoneheather", () => {
  const index = indexMatchRows([
    row({ token: "stone", address: "8216 Stone Heather Ct", zip: "89139" }),
  ]);
  assert.notEqual(matchKeys("8216 Stone Heather Ct", "89139").strict, matchKeys("8216 Stoneheather Ct", "89139").strict);
  const hit = lookupMatch(index, "8216 Stoneheather Ct", "89139");
  assert.equal(hit?.token, "stone");
});

test("a shared spacing key is not given to the wrong person", () => {
  const index = indexMatchRows([
    row({ token: "spaced", address: "10 Oak Wood Dr", zip: "89111" }),
    row({ token: "compact", address: "10 Oakwood Dr", zip: "89111" }),
  ]);
  assert.equal(lookupMatch(index, "10 Oak Wood Drive", "89111")?.token, "spaced");
  assert.equal(lookupMatch(index, "10 Oakwood Dr", "89111")?.token, "compact");
  assert.equal(lookupMatch(index, "10 O a k w o o d Dr", "89111"), undefined);
});

test("unit markers match across # and Apt", () => {
  const index = indexMatchRows([row({ token: "unit", address: "100 Main St Apt 12", zip: ZIP })]);
  const mls = formatStreetLine({
    streetNumber: "100",
    streetName: "Main",
    streetSuffix: "Street",
    unitNumber: "12",
  });
  assert.equal(lookupMatch(index, mls, ZIP)?.token, "unit");
});

test("a blank ZIP is recovered from the address text", () => {
  assert.equal(recoverZip("8216 Stone Heather Ct, Las Vegas, NV 89144", ""), "89144");
  assert.equal(recoverZip("8216 Stone Heather Ct", ""), "");
  assert.equal(recoverZip("4131 North Lamont Street", "89130-1234"), "89130");
  const index = indexMatchRows([
    row({ token: "zip", address: "8216 Stone Heather Ct, Las Vegas, NV 89144", zip: "" }),
  ]);
  assert.equal(lookupMatch(index, "8216 Stoneheather Ct", "89144")?.token, "zip");
});

test("every street on a contact can match", () => {
  const index = indexMatchRows([
    row({
      token: "peggy",
      firstName: "Peggy",
      lastName: "Yuen",
      address: "1 Mail Drop Rd",
      zip: "89101",
      addresses: [
        { street: "1 Mail Drop Rd", city: "Las Vegas", state: "NV", zip: "89101" },
        { street: "4131 North Lamont Street", city: "Las Vegas", state: "NV", zip: ZIP },
      ],
    }),
  ]);
  assert.equal(lookupMatch(index, "4131 N Lamont St", ZIP)?.token, "peggy");
  assert.equal(lookupMatch(index, "1 Mail Drop Road", "89101")?.token, "peggy");
});

test("out-of-state contacts stay in the match index", () => {
  const index = indexMatchRows([
    row({
      token: "ca",
      firstName: "Pat",
      lastName: "Out",
      address: "1 Market St",
      city: "San Francisco",
      state: "CA",
      zip: "94105",
    }),
  ]);
  assert.equal(index.indexed, 1);
  assert.equal(lookupMatch(index, "1 Market Street", "94105", "San Francisco", "CA")?.token, "ca");
});

test("the importer keeps out-of-state contacts and every street, without mailing them", () => {
  const person = {
    id: 77,
    firstName: "Peggy",
    lastName: "Yuen",
    emails: [{ value: "peggy@example-home.com" }],
    addresses: [
      { street: "1 Market St", city: "San Francisco", state: "CA", code: "94105" },
      { street: "4131 North Lamont Street", city: "Las Vegas", state: "NV", code: "" },
      { street: "", city: "Las Vegas", state: "NV", code: "89130" },
    ],
  };
  assert.equal(personToHomeowner(person), null);
  const stored = personForStore(person);
  assert.ok(stored);
  assert.equal(stored.addresses.length, 2);
  assert.equal(stored.address, "1 Market St");
  assert.equal(stored.zip, "94105");
  assert.equal(isEligible({ email: stored.email, state: stored.state, zip: stored.zip }), false);
  const second = stored.addresses[1];
  assert.equal(second.street, "4131 North Lamont Street");
  assert.equal(second.zip, "");
});

test("a blank ZIP field is not rewritten, even when the street line contains one", () => {
  const stored = personForStore({
    id: 88,
    firstName: "Lyn",
    lastName: "Miller",
    emails: [{ value: "lyn@example-home.com" }],
    addresses: [{ street: "8216 Stone Heather Ct, Las Vegas, NV 89144", city: "Las Vegas", state: "NV", code: "" }],
  });
  assert.equal(stored.zip, "");
  assert.equal(isEligible({ email: stored.email, zip: stored.zip }), false);
  const index = indexMatchRows([stored]);
  assert.equal(lookupMatch(index, "8216 Stoneheather Ct", "89144")?.token, stored.token);
});

test("MLS failure logs keep status text and drop secrets", () => {
  const snippet = mlsErrorSnippet(
    'sortBy must be one of statusAscListDateDesc REPLIERS-API-KEY: secret-key-value sk_live_abc123',
  );
  assert.match(snippet, /HTTP|sortBy|statusAscListDateDesc/);
  assert.equal(snippet.includes("secret-key-value"), false);
  assert.equal(snippet.includes("sk_live_abc123"), false);
});

await Promise.all(tests);
console.log(`\n${passed} passed`);
