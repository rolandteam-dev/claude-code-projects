#!/usr/bin/env node
/**
 * Seller invite and monthly value email templates. No network, no send.
 *
 *   npm run homeowners:email:test
 */
import assert from "node:assert/strict";
import {
  renderWelcomeEmailHtml,
  renderWelcomeEmailText,
  welcomeEmailSubject,
  renderValueEmailHtml,
  renderValueEmailText,
  valueEmailSubject,
} from "../../src/lib/homeowners/email.ts";
import { homeownerBrand } from "../../src/lib/homeowners/brand.ts";

const POSTAL = "8945 W Russell Rd #170, Las Vegas, NV 89148";
process.env.HOMEOWNER_POSTAL_ADDRESS = POSTAL;

const now = "2026-12-27T12:00:00.000Z";

function home(overrides = {}) {
  return {
    id: "email-selftest",
    token: "email-selftest-token",
    firstName: "Sarah",
    lastName: "Sample",
    email: "sarah@example.com",
    address: "1234 Sample Ave",
    city: "Las Vegas",
    state: "NV",
    zip: "89148",
    subscribed: true,
    source: "email-selftest",
    createdAt: now,
    updatedAt: now,
    estimates: [{ date: "2026-12-27", value: 625000, low: 595000, high: 655000 }],
    views: [],
    ...overrides,
  };
}

const EMOJI = /\p{Extended_Pictographic}/u;
const DASHES = /[\u2013\u2014]/;
const STAR = /\u2726/;

function assertCleanCopy(label, text) {
  assert.equal(DASHES.test(text), false, `${label} must not contain em or en dashes`);
  assert.equal(STAR.test(text), false, `${label} must not contain star symbols`);
  assert.equal(EMOJI.test(text), false, `${label} must not contain emojis`);
  assert.equal(/\bbroker\b/i.test(text), false, `${label} must not call Mike a broker`);
  assert.equal(/\bowner\b/i.test(text), false, `${label} must not call Mike an owner`);
  assert.equal(/fello|rtello|hifello/i.test(text), false, `${label} must not mention Fello or RTello`);
}

function assertCompliance(label, html, text) {
  assertCleanCopy(`${label} html`, html);
  assertCleanCopy(`${label} text`, text);
  for (const body of [html, text]) {
    assert.match(body, /\(702\) 830-9366/, `${label} must keep the Roland Team phone`);
    assert.match(body, /The Roland Team \| LPT Realty/, `${label} must keep the legal name`);
    assert.match(body, /8945 W Russell Rd #170, Las Vegas, NV 89148/, `${label} must keep the postal address`);
    assert.match(body, /Automated estimate, not an appraisal\. Equal Housing Opportunity\./, `${label} must keep the appraisal line`);
    assert.match(body, /Unsubscribe/, `${label} must keep the unsubscribe link`);
    assert.match(body, /\/api\/dashboard\/unsubscribe\?token=email-selftest-token/, `${label} must keep the tokened unsubscribe URL`);
  }
  assert.match(html, /#f5f5f7/, `${label} must use the Apple light outer background`);
  assert.match(html, /#1d1d1f/, `${label} must use the primary text / pill color`);
  assert.match(html, /#b08d3c/, `${label} must use the gold eyebrow`);
  assert.match(html, /Recent Sales/);
  assert.match(html, /Live Rates/);
  assert.match(html, /Home Equity/);
  assert.match(html, /border-radius:\s*980px/, `${label} must use the dark pill CTA`);
  assert.doesNotMatch(html, /position:\s*absolute/, `${label} range bar must stay email-safe`);
  assert.doesNotMatch(html, /linear-gradient/, `${label} must not rely on CSS gradients`);
  assert.doesNotMatch(html, /From:/, `${label} must not include the mockup preview bar`);
  assert.doesNotMatch(html, /Subject:/, `${label} must not include the mockup preview bar`);
  assert.ok(text.trim().length > 40, `${label} plain text must be a real alternative`);
  assert.equal(text.includes("<"), false, `${label} plain text must not include HTML tags`);
}

let passed = 0;
const cases = [];
function test(name, fn) {
  cases.push([name, fn]);
}

test("welcome with estimate matches the Apple Editorial Light invite", () => {
  const h = home();
  const html = renderWelcomeEmailHtml(h, "seller-lead");
  const text = renderWelcomeEmailText(h, "seller-lead");
  const subject = welcomeEmailSubject(h);
  assertCompliance("welcome with estimate", html, text);
  assertCleanCopy("welcome subject", subject);
  assert.equal(subject, "Your Las Vegas home value dashboard");
  assert.match(html, /Private home value dashboard/);
  assert.match(html, /Your home value,/);
  assert.match(html, /in one place\./);
  assert.match(html, /Prepared for Sarah/);
  assert.match(html, /1234 Sample Ave, Las Vegas, NV 89148/);
  assert.match(html, /\$625,000/);
  assert.match(html, /Likely range/);
  assert.match(html, /\$595,000/);
  assert.match(html, /\$655,000/);
  assert.match(html, /View my home dashboard/);
  assert.match(html, /asked about selling your home/);
  assert.match(text, /Estimated value: \$625,000/);
  assert.match(text, /Likely range: \$595,000 to \$655,000/);
  assert.match(text, /View my home dashboard: /);
  assert.equal(homeownerBrand.email, "mike@therolandteam.com");
});

test("welcome without estimate stays on the same clean layout", () => {
  const h = home({ estimates: [] });
  const html = renderWelcomeEmailHtml(h);
  const text = renderWelcomeEmailText(h);
  const subject = welcomeEmailSubject(h);
  assertCompliance("welcome without estimate", html, text);
  assertCleanCopy("welcome no-estimate subject", subject);
  assert.equal(subject, "A couple details to value your Las Vegas home");
  assert.match(html, /Let's finish your/);
  assert.match(html, /home valuation\./);
  assert.match(html, /beds, baths, and square footage/);
  assert.match(html, /Add my home details/);
  assert.doesNotMatch(html, /Estimated value/);
  assert.doesNotMatch(html, /Likely range/);
  assert.match(text, /Add my home details: /);
  assert.match(html, /requested your home value/);
});

test("monthly value email keeps estimate, range, and movement", () => {
  const h = home({
    estimates: [
      { date: "2026-08-01", value: 610000, low: 580000, high: 640000 },
      { date: "2026-12-27", value: 625000, low: 595000, high: 655000 },
    ],
  });
  const html = renderValueEmailHtml(h);
  const text = renderValueEmailText(h);
  const subject = valueEmailSubject(h);
  assertCompliance("monthly value", html, text);
  assertCleanCopy("value subject", subject);
  assert.equal(subject, "Your Las Vegas home is up about $15,000");
  assert.match(html, /Monthly home value update/);
  assert.match(html, /Your home value,/);
  assert.match(html, /this month\./);
  assert.match(html, /\$625,000/);
  assert.match(html, /Likely range/);
  assert.match(html, /up \$15,000/);
  assert.match(html, /\+2\.5%/);
  assert.match(html, /View my home dashboard/);
  assert.match(text, /Estimated value: \$625,000/);
  assert.match(text, /Likely range: \$595,000 to \$655,000/);
  assert.match(text, /up \$15,000 \(\+2\.5%\)/);
});

test("monthly value email without a baseline omits the movement line", () => {
  const h = home();
  const html = renderValueEmailHtml(h);
  const text = renderValueEmailText(h);
  assertCompliance("monthly value no baseline", html, text);
  assert.equal(valueEmailSubject(h), "Your Las Vegas home, my latest estimate");
  assert.doesNotMatch(html, /Since I started tracking it/);
  assert.doesNotMatch(text, /Since I started tracking it/);
});

test("a drop in value still renders without fancy minus signs", () => {
  const h = home({
    city: "Henderson",
    estimates: [
      { date: "2026-08-01", value: 640000, low: 610000, high: 670000 },
      { date: "2026-12-27", value: 625000, low: 595000, high: 655000 },
    ],
  });
  const html = renderValueEmailHtml(h);
  const text = renderValueEmailText(h);
  assertCompliance("monthly value drop", html, text);
  assert.equal(valueEmailSubject(h), "Your Henderson home, my latest estimate");
  assert.match(html, /down \$15,000/);
  assert.match(html, /-2\.3%/);
  assert.match(text, /down \$15,000 \(-2\.3%\)/);
});

for (const [name, fn] of cases) {
  try {
    await fn();
    passed++;
  } catch (e) {
    console.error(`FAIL ${name}\n`, e);
    process.exitCode = 1;
  }
}
console.log(`${passed}/${cases.length} passed${process.exitCode ? ", some FAILED" : ""}`);
