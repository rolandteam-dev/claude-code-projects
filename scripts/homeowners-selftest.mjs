#!/usr/bin/env node
/**
 * Self-test for the do-not-mail (suppression) checks on every automated
 * homeowner email: seller home report, weekly digest, seller-lead welcome.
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
import { register } from "node:module";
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

// ---- Everything below loads the real modules (they import each other without
// extensions, so register the resolver first).
register("./ts-resolve-hooks.mjs", import.meta.url);
process.env.HOMEOWNER_TOKEN_SALT = "selftest-salt";
const read = (...p) => readFileSync(join(ROOT, ...p), "utf8");
const { personToHomeowner } = await import("../src/lib/homeowners/fubMap.ts");
const { homeownerStore } = await import("../src/lib/homeowners/store.ts");
const { checkFubSuppression, liveRecheckEnabled } = await import("../src/lib/homeowners/fubSuppress.ts");
const { sendValueEmail, sendWelcomeEmail } = await import("../src/lib/homeowners/email.ts");

const fubPerson = (id, tags = [], over = {}) => ({
  id,
  firstName: "Pat",
  lastName: `Tester${id}`,
  emails: [{ value: `pat${id}@gmail.com` }],
  phones: [],
  addresses: [{ street: `${id} Main St`, city: "Las Vegas", state: "NV", code: "89131" }],
  tags,
  ...over,
});
async function acheck(label, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${label}`);
  } catch (err) {
    console.error(`  ✗ ${label}\n    ${err.message}`);
    process.exitCode = 1;
  }
}

await acheck("FUB import keeps a flagged contact but records why it must not be mailed", () => {
  const clean = personToHomeowner(fubPerson(9001, ["Seller", "Las Vegas"]));
  const bounced = personToHomeowner(fubPerson(9002, ["Seller", "Bounced"]));
  assert.equal(clean.suppressedReason, undefined);
  assert.equal(bounced.suppressedReason, 'suppressed by tag "Bounced"');
  assert.equal(bounced.subscribed, true, "suppression is separate from the homeowner's own unsubscribe");
  assert.equal(personToHomeowner(fubPerson(9003, [], { emails: [{ value: "x@notvalidemail.com" }] })), null, "ineligible contacts are still dropped");
  assert.equal(personToHomeowner(fubPerson(9004, [], { stage: "Trash" })).suppressedReason, 'suppressed by stage "Trash"');
});

await acheck("the store never offers a suppressed contact to the digest, and un-suppressing restores it", async () => {
  const store = homeownerStore();
  const a = personToHomeowner(fubPerson(9101, ["Seller"]));
  const b = personToHomeowner(fubPerson(9102, ["Seller", "NO_MARKETING"]));
  await store.upsertContacts([a, b]);
  const due = async () => (await store.listDueForEmail(14)).map((h) => h.token);
  assert.ok((await due()).includes(a.token), "clean contact is due");
  assert.ok(!(await due()).includes(b.token), "suppressed contact is not");
  await store.setSuppressed(b.token, null);
  assert.ok((await due()).includes(b.token), "cleared contact is due again");
  await store.setSuppressed(a.token, 'suppressed by tag "Bounced"');
  assert.ok(!(await due()).includes(a.token), "a live check that finds a tag takes them out of the due list");
  assert.equal((await store.getByToken(a.token)).subscribed, true, "setSuppressed never touches subscribed");
});

await acheck("a re-import follows the tags: added tag suppresses, removed tag clears", async () => {
  const store = homeownerStore();
  const first = personToHomeowner(fubPerson(9201, ["Seller"]));
  await store.upsertContacts([first]);
  await store.upsertContacts([personToHomeowner(fubPerson(9201, ["Seller", "Unsubscribed"]))]);
  assert.match((await store.getByToken(first.token)).suppressedReason, /Unsubscribed/);
  await store.upsertContacts([personToHomeowner(fubPerson(9201, ["Seller"]))]);
  assert.equal((await store.getByToken(first.token)).suppressedReason, undefined);
});

await acheck("a self-requested record update keeps what FUB last said", async () => {
  const store = homeownerStore();
  const rec = personToHomeowner(fubPerson(9301, ["Seller", "Bounced"]));
  await store.upsertContacts([rec]);
  await store.upsert({ ...rec, suppressedReason: undefined }); // the public estimator carries no FUB tags
  assert.match((await store.getByToken(rec.token)).suppressedReason, /Bounced/);
});

await acheck("the weekly digest email and the seller-lead welcome refuse a suppressed contact before any network call", async () => {
  process.env.HOMEOWNER_EMAIL_ENABLED = "true";
  process.env.RESEND_API_KEY = "re_selftest_not_real";
  process.env.HOMEOWNER_FROM_EMAIL = "Test <home@example.test>";
  const h = personToHomeowner(fubPerson(9401, ["Seller", "NOCONTACT"]));
  h.estimates = [{ date: "2026-01-01", value: 500000 }];
  assert.deepEqual(await sendValueEmail(h), { sent: false, reason: 'suppressed by tag "NOCONTACT"' });
  assert.deepEqual(await sendWelcomeEmail(h, { reason: "seller-lead" }), { sent: false, reason: 'suppressed by tag "NOCONTACT"' });
  delete process.env.HOMEOWNER_EMAIL_ENABLED;
  assert.match((await sendValueEmail(h)).reason, /sending disabled/, "the master switch still comes first");
});

await acheck("a welcome email the homeowner asked for is not blocked by a CRM tag", () => {
  const src = read("src", "lib", "homeowners", "email.ts");
  assert.match(src, /opts\.reason === "seller-lead" && h\.suppressedReason/, "only the seller-lead welcome is gated");
  const welcome = src.slice(src.indexOf("export async function sendWelcomeEmail"), src.indexOf("export async function sendCashOfferEmail"));
  const lines = welcome.split("\n").filter((l) => l.includes("h.suppressedReason") && !l.trim().startsWith("//"));
  assert.ok(lines.length >= 1, "the welcome must check suppression for seller-lead sends");
  for (const l of lines) assert.ok(l.includes('opts.reason === "seller-lead"'), `ungated suppression check would block requested welcomes: ${l.trim()}`);
});

await acheck("the live FUB check clears, suppresses, and fails closed", async () => {
  const env = { FUB_API_KEY: "key_selftest" };
  const reply = (status, body) => async (url, init) => {
    reply.seen = { url: String(url), auth: init?.headers?.Authorization };
    return { status, ok: status >= 200 && status < 300, json: async () => body };
  };
  assert.deepEqual(await checkFubSuppression("77", reply(200, fubPerson(77, ["Seller"])), env), { status: "clear" });
  assert.match(reply.seen.url, /\/v1\/people\/77\?fields=allFields$/);
  assert.match(reply.seen.auth, /^Basic /);
  assert.deepEqual(await checkFubSuppression("77", reply(200, fubPerson(77, ["Bounced"])), env), { status: "suppressed", reason: 'suppressed by tag "Bounced"' });
  for (const [label, f] of [
    ["404", reply(404, {})],
    ["500", reply(500, {})],
    ["thrown", async () => { throw new Error("network down"); }],
  ]) {
    assert.equal((await checkFubSuppression("77", f, env)).status, "unknown", `${label} must not read as clear`);
  }
  assert.equal((await checkFubSuppression("77", reply(200, {}), {})).status, "unknown", "no API key means unknown, not clear");
  assert.equal((await checkFubSuppression("", reply(200, {}), env)).status, "unknown");
  assert.equal(liveRecheckEnabled({}), true);
  assert.equal(liveRecheckEnabled({ HOMEOWNER_FUB_RECHECK: "false" }), false);
  assert.equal(liveRecheckEnabled({ HOMEOWNER_FUB_RECHECK: "true" }), true);
});

await acheck("the digest asks FUB before the value lookup, and writes nothing on a dry run", () => {
  const src = read("src", "app", "api", "cron", "homeowner-digest", "route.ts");
  const loop = src.slice(src.indexOf("for (const h of batch)"));
  const live = loop.indexOf("checkFubSuppression(h.fubPersonId)");
  assert.ok(live > 0, "digest must call the live check");
  assert.ok(live < loop.indexOf("valueHome(h)"), "live check comes before the billable lookup");
  assert.ok(live < loop.indexOf("sendValueEmail(h)"));
  assert.match(loop, /status === "suppressed"[\s\S]*?if \(!dryRun\) await store\.setSuppressed[\s\S]*?continue;/, "suppressed: record it (live runs only) and skip");
  assert.match(loop, /status === "unknown"[\s\S]*?continue;/, "unverifiable: skip, do not send");
  assert.match(src, /eligibleList = eligibleList\.filter\(\(h\) => !h\.suppressedReason\)/);
});

await acheck("Postgres drops suppressed rows from the due query, adds the column, and refreshes it on every import", () => {
  const src = read("src", "lib", "homeowners", "postgres.ts");
  assert.match(src, /ADD COLUMN IF NOT EXISTS suppressed_reason text/);
  assert.equal(src.split("AND suppressed_reason IS NULL").length - 1, 2, "both listDueForEmail queries filter on it");
  assert.match(src, /suppressed_reason = EXCLUDED\.suppressed_reason/, "bulk import refreshes (and clears) it");
  const single = src.slice(src.indexOf("async upsert(h)"), src.indexOf("async upsertContacts"));
  assert.doesNotMatch(single, /suppressed_reason/, "the single self-requested upsert must leave it alone");
  assert.match(src, /async setSuppressed\(token, reason\)/);
});

console.log(`\n${passed} checks passed`);
