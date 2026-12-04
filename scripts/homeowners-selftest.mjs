#!/usr/bin/env node
/**
 * Self-test for the seller home-report suppression check.
 *
 *   npm run homeowners:test
 *
 * No Follow Up Boss key or network. Imports the TypeScript module directly
 * (Node's built-in type stripping), so it tests the code that ships.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { suppressionReason, suppressionSet, normalizeTag, SUPPRESS_TAGS } from "../src/lib/homeowners/suppression.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0;
function check(label, fn) {
  try {
    fn();
    passed++;
    console.log(`  ✓ ${label}`);
  } catch (err) {
    console.error(`  ✗ ${label}\n    ${err.message}`);
    process.exitCode = 1;
  }
}
const NO_ENV = {};

check("tags match after dropping case, spaces, underscores and hyphens", () => {
  for (const t of ["NO_MARKETING", "No Marketing", "no-marketing", "nomarketing", "  No_Marketing "]) {
    assert.ok(suppressionReason({ tags: ["Seller", t] }, NO_ENV), `${t} must suppress`);
  }
  assert.equal(normalizeTag("Do_Not-Contact "), "donotcontact");
});

check("every built-in do-not-mail tag suppresses, and names the tag as it appears", () => {
  const real = ["NO_MARKETING", "Bounced", "NOCONTACT", "no contact", "Do_Not_Contact", "Do Not Email", "do-not-surface", "NO_EMAIL", "LISTING_ALERT_UNSUB", "Unsubscribed"];
  for (const t of real) {
    const r = suppressionReason({ tags: ["Seller", t] }, NO_ENV);
    assert.ok(r && r.includes(`"${t}"`), `${t} -> ${r}`);
  }
  assert.equal(SUPPRESS_TAGS.length, 9, "every built-in is exercised above (two spellings of NOCONTACT)");
});

check("phone-only tags do not block email", () => {
  for (const t of ["NOTEXT", "DNC REGISTERED", "Y_DNC_REGISTRY_TRUE", "Texting_Betty_Unsubscribed", "Remi Stop", "NOVOICE", "speculo_do_not_call"]) {
    assert.equal(suppressionReason({ tags: ["Seller", t] }, NO_ENV), null, `${t} is a phone/text tag`);
  }
});

check("a clean seller lead, and missing data, are not suppressed", () => {
  assert.equal(suppressionReason({ tags: ["Seller", "Las Vegas", "89131", "zbuyer", "Cash Offer Script"], stage: "Lead" }, NO_ENV), null);
  assert.equal(suppressionReason({}, NO_ENV), null);
  assert.equal(suppressionReason(null, NO_ENV), null);
  assert.equal(suppressionReason({ tags: "not-an-array" }, NO_ENV), null);
  assert.equal(suppressionReason({ tags: [null, undefined, 7] }, NO_ENV), null);
});

check("a lead in stage Trash is suppressed", () => {
  assert.match(suppressionReason({ tags: ["Seller"], stage: "Trash" }, NO_ENV), /suppressed by stage "Trash"/);
  assert.equal(suppressionReason({ tags: ["Seller"], stage: "Nurture" }, NO_ENV), null);
});

check("a Seller lead that also carries Bounced is suppressed (the case seen in FUB)", () => {
  const person = { tags: ["Las Vegas", "Seller", "89131", "Bounced", "kts zbuyer texting betty", "Cash Offer Script", "zbuyer", "Y_DNC_REGISTRY_TRUE", "DNC REGISTERED"] };
  assert.equal(suppressionReason(person, NO_ENV), 'suppressed by tag "Bounced"');
});

check("SELLER_SUPPRESS_TAGS_IGNORE lets a built-in through; _EXTRA adds one", () => {
  const p = { tags: ["Seller", "NO_EMAIL"] };
  assert.ok(suppressionReason(p, NO_ENV));
  assert.equal(suppressionReason(p, { SELLER_SUPPRESS_TAGS_IGNORE: "no email" }), null, "ignored in any spelling");
  assert.equal(suppressionReason({ tags: ["Seller", "Bounced"] }, { SELLER_SUPPRESS_TAGS_IGNORE: "NO_EMAIL" }) !== null, true, "ignoring one tag leaves the rest");
  assert.ok(suppressionReason({ tags: ["Seller", "Has Agent"] }, { SELLER_SUPPRESS_TAGS_EXTRA: "has_agent, other" }));
  assert.ok(suppressionSet({ SELLER_SUPPRESS_TAGS_EXTRA: "" }).size === SUPPRESS_TAGS.length, "empty extra changes nothing");
});

check("sellerAuto applies the check before anything is claimed, stored or sent", () => {
  const src = readFileSync(join(ROOT, "src", "lib", "homeowners", "sellerAuto.ts"), "utf8");
  assert.match(src, /import \{ suppressionReason \} from "\.\/suppression";/);
  const send = src.slice(src.indexOf("export async function maybeSendSellerReport"));
  const at = send.indexOf("suppressionReason(person)");
  assert.ok(at > 0, "maybeSendSellerReport must call it");
  for (const later of ["upsertContacts", "claimSellerPerson", "claimSellerSend", "addSentTag(", "sendWelcomeEmail("]) {
    assert.ok(at < send.indexOf(later), `suppression must come before ${later}`);
  }
  assert.ok(send.indexOf("suppressionReason(person)") < send.indexOf("isSellerCandidate(person, opts.manual)"), "and before the candidate check, so the reason is accurate");
  const cand = src.slice(src.indexOf("export function isSellerCandidate"), src.indexOf("async function addSentTag"));
  assert.match(cand, /suppressionReason\(person\)/, "isSellerCandidate must exclude suppressed leads so they never use up a run's cap");
});

console.log(`\n${passed} checks passed`);
