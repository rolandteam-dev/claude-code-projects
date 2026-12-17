#!/usr/bin/env node
/**
 * Signed email links for the Segment Watch admin pages. No network.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  ADMIN_LINK_PAGES,
  ADMIN_LINK_TTL_DAYS,
  adminEmailUrl,
  adminNavQuery,
  checkAdminAccess,
  signAdminLink,
  verifyAdminLink,
} from "../../src/lib/reports/adminLink.ts";
import { renderSegmentWatchEmail } from "../../src/lib/reports/daily.ts";
import { buildReferralReport } from "../../src/lib/referralWatch/report.ts";

const env = { ADMIN_TOKEN: "test-admin-secret-value" };
const other = { ADMIN_TOKEN: "a-different-secret" };
const now = Date.UTC(2026, 11, 17, 13, 30);
const DAY = 86400_000;

// Round trip, scoped per page.
for (const page of ADMIN_LINK_PAGES) {
  const link = signAdminLink(page, { now, env });
  assert.match(link, /^\d{10}\.[A-Za-z0-9_-]{43}$/, page);
  assert.ok(verifyAdminLink(page, link, { now, env }).ok, page);
  assert.ok(checkAdminAccess(page, { link }, { now, env }).ok, page);
  for (const otherPage of ADMIN_LINK_PAGES) {
    if (otherPage !== page) assert.equal(verifyAdminLink(otherPage, link, { now, env }).ok, false, `${page} -> ${otherPage}`);
  }
}

const rw = signAdminLink("/admin/referral-watch", { now, env });

// Valid for 14 days, then not.
assert.equal(ADMIN_LINK_TTL_DAYS, 14);
assert.ok(verifyAdminLink("/admin/referral-watch", rw, { now: now + 13 * DAY, env }).ok);
assert.equal(verifyAdminLink("/admin/referral-watch", rw, { now: now + 14 * DAY + 1000, env }).reason, "expired");

// Tampering, wrong secret, junk.
const [exp, sig] = rw.split(".");
const forgedExp = `${Number(exp) + 30 * 86400}.${sig}`;
assert.equal(verifyAdminLink("/admin/referral-watch", forgedExp, { now, env }).reason, "bad_signature");
const flipped = sig.slice(0, -1) + (sig.endsWith("A") ? "B" : "A");
assert.equal(verifyAdminLink("/admin/referral-watch", `${exp}.${flipped}`, { now, env }).ok, false);
assert.equal(verifyAdminLink("/admin/referral-watch", rw, { now, env: other }).ok, false);
for (const junk of ["", "abc", "123.456", `${exp}.`, "../../etc"]) {
  assert.equal(verifyAdminLink("/admin/referral-watch", junk, { now, env }).ok, false, junk);
}
assert.equal(verifyAdminLink("/admin/referral-watch", rw, { now, env: {} }).reason, "not_configured");

// The link never contains the admin key.
assert.ok(!rw.includes(env.ADMIN_TOKEN));
const url = adminEmailUrl("https://home.therolandteam.com/", "/admin/referral-watch", { now, env });
assert.ok(url.startsWith("https://home.therolandteam.com/admin/referral-watch?link="));
assert.ok(!url.includes(env.ADMIN_TOKEN));
assert.equal(adminEmailUrl("https://home.therolandteam.com", "/admin/referral-watch", { now, env: {} }), "https://home.therolandteam.com/admin/referral-watch");

// Access gate: key still works; bad key or bad link does not.
const viaKey = checkAdminAccess("/admin/referral-watch", { key: env.ADMIN_TOKEN }, { now, env });
assert.equal(viaKey.via, "key");
assert.equal(checkAdminAccess("/admin/referral-watch", { key: "wrong" }, { now, env }).ok, false);
assert.equal(checkAdminAccess("/admin/referral-watch", {}, { now, env }).ok, false);
assert.equal(checkAdminAccess("/admin/referral-watch", { link: rw }, { now: now + 20 * DAY, env }).ok, false);
assert.equal(checkAdminAccess("/admin/referral-watch", { key: "wrong", link: rw }, { now, env }).via, "link");
assert.equal(checkAdminAccess("/admin/referral-watch", { key: env.ADMIN_TOKEN }, { now, env: {} }).ok, false);

// In-page navigation keeps the credential that opened the page, never adds the key to a link visit.
const viaLink = checkAdminAccess("/admin/expireds", { link: signAdminLink("/admin/expireds", { now, env }) }, { now, env });
const navLink = adminNavQuery(viaLink, { days: "30" });
assert.match(navLink, /^\?link=/);
assert.match(navLink, /&days=30$/);
assert.ok(!navLink.includes(env.ADMIN_TOKEN));
const navKey = adminNavQuery(checkAdminAccess("/admin/closings", { key: env.ADMIN_TOKEN }, { now, env }), { days: "14", former: "1" });
assert.equal(navKey, `?key=${env.ADMIN_TOKEN}&days=14&former=1`);

// The rendered Segment Watch email signs every admin card link.
const saved = process.env.ADMIN_TOKEN;
process.env.ADMIN_TOKEN = env.ADMIN_TOKEN;
try {
  const referral = buildReferralReport({
    autoEnabled: false,
    alerts: [],
    propertyRefs: [],
    solds: [],
    listings: [],
    matchFormer: () => null,
    roster: [],
  });
  const html = renderSegmentWatchEmail({
    lookbackDays: 45,
    newListings: [],
    newSolds: [],
    newExpired: [],
    matchFormer: () => null,
    referral,
    pulled: { listings: 0, solds: 0, expired: 0 },
    matched: { listings: 0, solds: 0, expired: 0 },
  });
  assert.ok(!html.includes(env.ADMIN_TOKEN), "admin key must not appear in the email");
  assert.ok(!/[?&]key=/.test(html), "no ?key= in the email");
  for (const page of ADMIN_LINK_PAGES) {
    const re = new RegExp(`${page.replace(/\//g, "\\/")}\\?link=([^"&]+)`);
    const m = re.exec(html);
    assert.ok(m, `email links to ${page} with a signed link`);
    const link = decodeURIComponent(m[1].replace(/&amp;/g, "&"));
    assert.ok(verifyAdminLink(page, link, { env }).ok, `${page} link verifies`);
  }
} finally {
  if (saved === undefined) delete process.env.ADMIN_TOKEN;
  else process.env.ADMIN_TOKEN = saved;
}

// Pages accept the link and keep the key path; expireds hides the write button on link visits.
for (const page of ADMIN_LINK_PAGES) {
  const src = readFileSync(new URL(`../../src/app${page}/page.tsx`, import.meta.url), "utf8");
  assert.ok(src.includes(`checkAdminAccess("${page}"`), `${page} checks access`);
  assert.ok(src.includes("if (!access.ok)"), `${page} gates on access`);
  assert.ok(!src.includes("key !== expected"), `${page} no longer key-only`);
}
const expireds = readFileSync(new URL("../../src/app/admin/expireds/page.tsx", import.meta.url), "utf8");
assert.match(expireds, /access\.via === "key" \? \(\s*<TagExpiredButton/);

console.log("ok  admin email links");
