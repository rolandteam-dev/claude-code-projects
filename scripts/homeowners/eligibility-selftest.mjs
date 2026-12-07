#!/usr/bin/env node
/**
 * Self-test for ZIP normalization + homeowner eligibility.
 *
 *   npm run eligibility:test
 *
 * Covers the ZIP+4 fix: a valid Nevada ZIP+4 ("89052-1234", "89052 1234",
 * "890521234") must normalize to "89052" and read as eligible, while bad or
 * out-of-state data still fails. Every value below is made up.
 */
import assert from "node:assert/strict";
import { normalizeZip, eligibilityBucket, isEligible } from "../../src/lib/homeowners/eligibility.ts";

let passed = 0;
const ok = (name, cond) => {
  assert.ok(cond, name);
  passed++;
  console.log("  ✓", name);
};

const EMAIL = "owner@example-home.com"; // valid shape, so location is what's under test

// ---- normalizeZip -----------------------------------------------------------------
console.log("normalizeZip — ZIP+4 shapes reduce to 5 digits; bad data is unchanged:");
ok('"89052"      → "89052"', normalizeZip("89052") === "89052");
ok('"89052-1234" → "89052"', normalizeZip("89052-1234") === "89052");
ok('"89052 1234" → "89052"', normalizeZip("89052 1234") === "89052");
ok('"890521234"  → "89052"', normalizeZip("890521234") === "89052");
ok('"  89052 "   → "89052" (trimmed)', normalizeZip("  89052 ") === "89052");
ok('"90210-1234" → "90210" (still non-NV)', normalizeZip("90210-1234") === "90210");
ok('"8905"       → "8905"  (too short, unchanged)', normalizeZip("8905") === "8905");
ok('""           → ""      (empty, unchanged)', normalizeZip("") === "");
ok("null/undefined → \"\" (no throw)", normalizeZip(undefined) === "" && normalizeZip(null) === "");

// ---- eligibilityBucket / isEligible ----------------------------------------------
console.log("eligibilityBucket — Nevada ZIP+4 passes; bad/out-of-state still fails:");
const bucket = (zip) => eligibilityBucket({ email: EMAIL, zip });
ok('"89052"      → eligible', bucket("89052") === "eligible");
ok('"89052-1234" → eligible', bucket("89052-1234") === "eligible");
ok('"89052 1234" → eligible', bucket("89052 1234") === "eligible");
ok('"890521234"  → eligible', bucket("890521234") === "eligible");
ok('"  89052 "   → eligible', bucket("  89052 ") === "eligible");
ok('"90210-1234" → out-of-state (not eligible)', bucket("90210-1234") === "out-of-state" && !isEligible({ email: EMAIL, zip: "90210-1234" }));
ok('"8905"       → out-of-state (not eligible)', bucket("8905") === "out-of-state" && !isEligible({ email: EMAIL, zip: "8905" }));
ok('""           → unknown-location (not eligible)', bucket("") === "unknown-location" && !isEligible({ email: EMAIL, zip: "" }));
ok("missing zip  → unknown-location", eligibilityBucket({ email: EMAIL }) === "unknown-location");
// A Nevada ZIP+4 with an invalid email is still gated by the email rule, not location.
ok("invalid email beats a good NV ZIP+4", eligibilityBucket({ email: "noemail-x@notvalidemail.com", zip: "89052-1234" }) === "invalid-email");

console.log(`\neligibility selftest: ${passed} checks passed`);
