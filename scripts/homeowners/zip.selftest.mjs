#!/usr/bin/env node
/**
 * First-5 ZIP rule for the homeowner / seller-report engine.
 *
 *   npm run zip:test
 *
 * normalizeZip trims, keeps the first 5 digits, and returns null when there
 * are fewer than 5. Eligibility still applies ^89\d{3}$ to that result, so a
 * normalized non-Nevada ZIP stays out of state. No network, no database.
 */
import assert from "node:assert/strict";
import { normalizeZip, storedZip } from "../../src/lib/homeowners/zip.ts";
import { eligibilityBucket, isEligible } from "../../src/lib/homeowners/eligibility.ts";
import { personToHomeowner, pickAddress } from "../../src/lib/homeowners/fubMap.ts";

let passed = 0;

function test(name, fn) {
  fn();
  passed++;
  console.log(`ok  ${name}`);
}

const EMAIL = "owner@example-home.com";

test("89052 stays 89052", () => {
  assert.equal(normalizeZip("89052"), "89052");
});

test("89052-1234 keeps the first 5 digits", () => {
  assert.equal(normalizeZip("89052-1234"), "89052");
});

test("890521234 keeps the first 5 digits", () => {
  assert.equal(normalizeZip("890521234"), "89052");
});

test("spaces around a 5-digit ZIP are trimmed", () => {
  assert.equal(normalizeZip(" 89052 "), "89052");
});

test("89052 1234 keeps the first 5 digits", () => {
  assert.equal(normalizeZip("89052 1234"), "89052");
});

test("fewer than 5 digits is null", () => {
  assert.equal(normalizeZip("8905"), null);
});

test("empty string is null", () => {
  assert.equal(normalizeZip(""), null);
});

test("null is null", () => {
  assert.equal(normalizeZip(null), null);
});

test("90210-1234 normalizes to 90210", () => {
  assert.equal(normalizeZip("90210-1234"), "90210");
});

test("Nevada ZIP+4 is eligible", () => {
  for (const zip of ["89052", "89052-1234", "890521234", " 89052 ", "89052 1234"]) {
    assert.equal(eligibilityBucket({ email: EMAIL, zip }), "eligible", zip);
    assert.equal(isEligible({ email: EMAIL, zip }), true, zip);
  }
});

test("90210-1234 stays out of state", () => {
  assert.equal(eligibilityBucket({ email: EMAIL, zip: "90210-1234" }), "out-of-state");
  assert.equal(isEligible({ email: EMAIL, zip: "90210-1234" }), false);
});

test("a short ZIP is still not eligible", () => {
  assert.equal(normalizeZip("8905"), null);
  assert.equal(isEligible({ email: EMAIL, zip: "8905" }), false);
  assert.equal(eligibilityBucket({ email: EMAIL, zip: "8905" }), "out-of-state");
});

test("blank ZIP is unknown-location, not out of state", () => {
  assert.equal(eligibilityBucket({ email: EMAIL, zip: "" }), "unknown-location");
  assert.equal(eligibilityBucket({ email: EMAIL, zip: null }), "unknown-location");
  assert.equal(eligibilityBucket({ email: EMAIL }), "unknown-location");
});

test("invalid email still wins over a Nevada ZIP+4", () => {
  assert.equal(
    eligibilityBucket({ email: "noemail-x@notvalidemail.com", zip: "89052-1234" }),
    "invalid-email",
  );
});

test("FUB address code is stored as 5 digits", () => {
  const person = {
    id: 42,
    firstName: "Ada",
    lastName: "Lovelace",
    emails: [{ value: EMAIL }],
    addresses: [{ street: "1 Main St", city: "Henderson", state: "NV", code: "89052-1234" }],
  };
  assert.equal(pickAddress(person).zip, "89052");
  const homeowner = personToHomeowner(person);
  assert.ok(homeowner);
  assert.equal(homeowner.zip, "89052");
});

test("a 9-digit FUB code and a spaced ZIP are stored as 5 digits", () => {
  const base = {
    id: 7,
    firstName: "Ada",
    lastName: "Lovelace",
    emails: [{ value: EMAIL }],
  };
  const nine = personToHomeowner({
    ...base,
    addresses: [{ street: "1 Main St", city: "Henderson", state: "", code: "890521234" }],
  });
  const spaced = personToHomeowner({
    ...base,
    addresses: [{ street: "1 Main St", city: "Henderson", state: "", zip: " 89052 " }],
  });
  assert.equal(nine?.zip, "89052");
  assert.equal(spaced?.zip, "89052");
});

test("a non-Nevada ZIP+4 from FUB is not stored", () => {
  const person = {
    id: 9,
    firstName: "Ada",
    lastName: "Lovelace",
    emails: [{ value: EMAIL }],
    addresses: [{ street: "1 Main St", city: "Beverly Hills", state: "CA", code: "90210-1234" }],
  };
  assert.equal(pickAddress(person).zip, "90210");
  assert.equal(personToHomeowner(person), null);
});

test("storedZip keeps a 5-digit ZIP and leaves a short one unchanged", () => {
  assert.equal(storedZip("89052-1234"), "89052");
  assert.equal(storedZip(" 89052 "), "89052");
  assert.equal(storedZip("8905"), "8905");
  assert.equal(storedZip(""), "");
  assert.equal(storedZip(null), "");
});

console.log(`\n${passed} passed`);
