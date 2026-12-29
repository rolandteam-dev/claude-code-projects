#!/usr/bin/env node
/**
 * Homeowner activity → Follow Up Boss.
 * Bounce and spam-complaint must tag + note an existing person, never create
 * an event (events text the team a lead alert). Other kinds still create events.
 *
 *   npm run fub-activity:test
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sendHomeownerActivity } from "../../src/lib/homeowners/fubActivity.ts";
import { guideCatalogGaps, guideOffers } from "../../src/content/guideOffers.ts";
import {
  EMAIL_KIND_TAG,
  emailClickSpec,
  emailKindFromClick,
  resendEmailKindTags,
} from "../../src/lib/email/clickKind.ts";
import { forwardEmailClick } from "../../src/lib/email/forwardClick.ts";

const BOUNCE_LABEL =
  "Email hard-bounced — address undeliverable, suppressed from future sends";
const COMPLAINT_LABEL = "Reported our email as spam — suppressed and unsubscribed";

const EVENT_KINDS = {
  "dashboard-view": {
    type: "General Inquiry",
    source: "Home Value Dashboard",
    tags: ["Homeowner Activity", "Dashboard View"],
    message: "Viewed their home value dashboard",
  },
  "repeat-viewer": {
    type: "Seller Inquiry",
    source: "Home Value Dashboard",
    tags: ["Homeowner Activity", "Repeat Viewer"],
    message: "Checked their home value on 3+ days in the last week — actively watching",
  },
  "home-value-request": {
    type: "Seller Inquiry",
    source: "Home Value Request",
    tags: ["Homeowner Activity", "Home Value Request"],
    message: "Requested their home value",
  },
  unsubscribe: {
    type: "General Inquiry",
    source: "Home Value Dashboard",
    tags: ["Homeowner Activity", "Unsubscribed"],
    message: "Unsubscribed from home value updates — do not email",
  },
  "email-click": {
    type: "General Inquiry",
    source: "Home Value Email",
    tags: ["Homeowner Activity", "Email Click"],
    message: "Clicked through from a home value email",
  },
};

let passed = 0;
function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed++;
      console.log(`ok  ${name}`);
    });
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * @param {{ person?: { id: number | string } | null, fail?: (call: {url: string, method: string}) => Response | Error | null }} [opts]
 */
function installFetch(opts = {}) {
  const calls = [];
  const person = opts.person === undefined ? { id: 42 } : opts.person;
  const prev = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const method = (init.method ?? "GET").toUpperCase();
    const raw = typeof init.body === "string" ? init.body : undefined;
    const call = {
      url: String(url),
      method,
      body: raw ? JSON.parse(raw) : undefined,
      headers: init.headers ?? {},
    };
    calls.push(call);
    const failure = opts.fail?.(call);
    if (failure instanceof Error) throw failure;
    if (failure instanceof Response) return failure;
    if (method === "GET" && call.url.includes("/v1/people?")) {
      return jsonResponse({ people: person ? [person] : [] });
    }
    return jsonResponse({ ok: true });
  };
  return {
    calls,
    restore() {
      globalThis.fetch = prev;
    },
  };
}

function withEnv(run) {
  const prevKey = process.env.FUB_API_KEY;
  const prevField = process.env.FUB_DASHBOARD_FIELD;
  process.env.FUB_API_KEY = "test-key";
  delete process.env.FUB_DASHBOARD_FIELD;
  const net = installFetch();
  return Promise.resolve()
    .then(run)
    .then((result) => {
      net.result = result;
      return net;
    })
    .finally(() => {
      net.restore();
      if (prevKey === undefined) delete process.env.FUB_API_KEY;
      else process.env.FUB_API_KEY = prevKey;
      if (prevField === undefined) delete process.env.FUB_DASHBOARD_FIELD;
      else process.env.FUB_DASHBOARD_FIELD = prevField;
    });
}

function events(calls) {
  return calls.filter((c) => c.method === "POST" && c.url.includes("/v1/events"));
}
function notes(calls) {
  return calls.filter((c) => c.method === "POST" && c.url.includes("/v1/notes"));
}
function tagWrites(calls) {
  return calls.filter((c) => c.method === "PUT" && /\/v1\/people\/[^/?]+/.test(c.url));
}
function personCreates(calls) {
  return calls.filter((c) => c.method === "POST" && /\/v1\/people\/?(\?|$)/.test(c.url));
}
function lookups(calls) {
  return calls.filter((c) => c.method === "GET" && c.url.includes("/v1/people?"));
}

await test("a hard bounce tags the existing person and adds a note, and does not create an event", async () => {
  const net = await withEnv(() =>
    sendHomeownerActivity("email-bounce", {
      email: "charles@example.com",
      firstName: "Charles",
      lastName: "Brinker",
    }),
  );
  const result = net.result;
  assert.equal(result.sent, true);
  assert.equal(events(net.calls).length, 0);
  assert.equal(personCreates(net.calls).length, 0);

  const found = lookups(net.calls);
  assert.equal(found.length, 1);
  const lookup = new URL(found[0].url);
  assert.equal(lookup.searchParams.get("email"), "charles@example.com");
  assert.equal(lookup.searchParams.get("limit"), "1");

  const tags = tagWrites(net.calls);
  assert.equal(tags.length, 1);
  assert.match(tags[0].url, /\/v1\/people\/42\?mergeTags=true$/);
  assert.deepEqual(tags[0].body, { tags: ["Homeowner Activity", "Bounced"] });
  assert.equal(tags[0].headers["Content-Type"], "application/json");
  assert.match(tags[0].headers.Authorization, /^Basic /);

  const note = notes(net.calls);
  assert.equal(note.length, 1);
  assert.equal(note[0].body.personId, 42);
  assert.equal(note[0].body.body, BOUNCE_LABEL);
  assert.equal(note[0].body.isHtml, false);
  assert.ok(tags[0].body.tags.includes("Bounced"));
});

await test("a spam complaint uses the Unsubscribed tag and the complaint label, and does not create an event", async () => {
  const net = await withEnv(() =>
    sendHomeownerActivity("email-complaint", { email: "spam@example.com" }, "mailbox reported it"),
  );
  assert.equal(net.result.sent, true);
  assert.equal(events(net.calls).length, 0);
  assert.equal(personCreates(net.calls).length, 0);
  const tags = tagWrites(net.calls);
  assert.equal(tags.length, 1);
  assert.deepEqual(tags[0].body, { tags: ["Homeowner Activity", "Unsubscribed"] });
  const note = notes(net.calls);
  assert.equal(note.length, 1);
  assert.equal(note[0].body.personId, 42);
  assert.equal(note[0].body.body, `${COMPLAINT_LABEL}\nmailbox reported it`);
  assert.equal(note[0].body.isHtml, false);
});

await test("a missing Follow Up Boss person is logged and skipped, without creating a person or an event", async () => {
  const warnings = [];
  const prevWarn = console.warn;
  console.warn = (...args) => {
    warnings.push(args.map(String).join(" "));
  };
  const prevKey = process.env.FUB_API_KEY;
  process.env.FUB_API_KEY = "test-key";
  const net = installFetch({ person: null });
  try {
    const result = await sendHomeownerActivity("email-bounce", { email: "nobody@example.com" });
    assert.equal(result.sent, false);
    assert.equal(result.reason, "person_not_found");
    assert.equal(events(net.calls).length, 0);
    assert.equal(personCreates(net.calls).length, 0);
    assert.equal(tagWrites(net.calls).length, 0);
    assert.equal(notes(net.calls).length, 0);
    assert.ok(
      warnings.some((line) => /nobody@example.com/.test(line) && /skip|not creating|no Follow Up Boss person/i.test(line)),
      `expected a skip log, got ${JSON.stringify(warnings)}`,
    );
  } finally {
    console.warn = prevWarn;
    net.restore();
    if (prevKey === undefined) delete process.env.FUB_API_KEY;
    else process.env.FUB_API_KEY = prevKey;
  }
});

await test("a failed tag or note does not throw, and still does not create an event", async () => {
  const prevKey = process.env.FUB_API_KEY;
  process.env.FUB_API_KEY = "test-key";
  const net = installFetch({
    fail(call) {
      if (call.method === "PUT") return new Response("nope", { status: 500 });
      if (call.method === "POST" && call.url.includes("/v1/notes")) throw new Error("note down");
      return null;
    },
  });
  try {
    const result = await sendHomeownerActivity("email-complaint", { email: "spam@example.com" });
    assert.equal(result.sent, false);
    assert.equal(events(net.calls).length, 0);
    assert.equal(personCreates(net.calls).length, 0);
    assert.equal(tagWrites(net.calls).length, 1);
    assert.equal(notes(net.calls).length, 1);
  } finally {
    net.restore();
    if (prevKey === undefined) delete process.env.FUB_API_KEY;
    else process.env.FUB_API_KEY = prevKey;
  }
});

await test("a rate limit on lookup does not follow up with more Follow Up Boss calls", async () => {
  const prevKey = process.env.FUB_API_KEY;
  process.env.FUB_API_KEY = "test-key";
  const net = installFetch({
    fail(call) {
      if (call.method === "GET") return new Response("slow down", { status: 429 });
      return null;
    },
  });
  try {
    const result = await sendHomeownerActivity("email-bounce", { email: "charles@example.com" });
    assert.equal(result.sent, false);
    assert.equal(result.reason, "fub_429");
    assert.equal(net.calls.length, 1);
    assert.equal(events(net.calls).length, 0);
  } finally {
    net.restore();
    if (prevKey === undefined) delete process.env.FUB_API_KEY;
    else process.env.FUB_API_KEY = prevKey;
  }
});

await test("seller signals still create a Follow Up Boss event and do not write a note", async () => {
  for (const [kind, expect] of Object.entries(EVENT_KINDS)) {
    const prevKey = process.env.FUB_API_KEY;
    const prevField = process.env.FUB_DASHBOARD_FIELD;
    process.env.FUB_API_KEY = "test-key";
    delete process.env.FUB_DASHBOARD_FIELD;
    const net = installFetch();
    try {
      const result = await sendHomeownerActivity(kind, {
        email: "seller@example.com",
        firstName: "Sam",
        lastName: "Seller",
        phone: "7025550100",
      });
      assert.equal(result.sent, true, kind);
      assert.equal(notes(net.calls).length, 0, kind);
      assert.equal(tagWrites(net.calls).length, 0, kind);
      const posted = events(net.calls);
      assert.equal(posted.length, 1, kind);
      assert.equal(posted[0].body.type, expect.type, kind);
      assert.equal(posted[0].body.source, expect.source, kind);
      assert.deepEqual(posted[0].body.person.tags, expect.tags, kind);
      assert.equal(posted[0].body.message, expect.message, kind);
      assert.equal(posted[0].body.person.emails[0].value, "seller@example.com", kind);
    } finally {
      net.restore();
      if (prevKey === undefined) delete process.env.FUB_API_KEY;
      else process.env.FUB_API_KEY = prevKey;
      if (prevField === undefined) delete process.env.FUB_DASHBOARD_FIELD;
      else process.env.FUB_DASHBOARD_FIELD = prevField;
    }
  }
});

await test("the Resend webhook still suppresses locally before reflecting bounce and complaint to Follow Up Boss", () => {
  const src = readFileSync(new URL("../../src/app/api/webhooks/resend/route.ts", import.meta.url), "utf8");
  const suppressAt = src.indexOf("suppressByEmail(email)");
  const reflectAt = src.indexOf('sendHomeownerActivity(complaint ? "email-complaint" : "email-bounce"');
  assert.ok(suppressAt > 0, "local suppressByEmail missing");
  assert.ok(reflectAt > suppressAt, "FUB reflect must stay after local suppression");
  assert.doesNotMatch(src, /\/v1\/events/);
  assert.match(src, /return NextResponse\.json\(\{ ok: true, event: payload\.type, suppressed, fub: fub\.sent \}\)/);
});

await test("bounce and complaint tags stay in the set the seller path and suppression sync read", () => {
  const seller = readFileSync(new URL("../../src/lib/homeowners/sellerAuto.ts", import.meta.url), "utf8");
  const sync = readFileSync(new URL("../../src/app/api/cron/fub-suppress-sync/route.ts", import.meta.url), "utf8");
  const suppression = readFileSync(new URL("../../src/lib/engine/suppression.ts", import.meta.url), "utf8");
  assert.match(suppression, /"Bounced, Unsubscribed, Complained, Do Not Email"/);
  assert.match(seller, /fubSuppressTags/);
  assert.match(seller, /isSuppressedInFub/);
  assert.match(sync, /suppressTags\(\)/);
  assert.match(seller, /if \(isSuppressedInFub\(person\)\) return skip\("suppressed in FUB/);
});

await test("a home value email click stays labeled exactly as it is today", async () => {
  const prevKey = process.env.FUB_API_KEY;
  process.env.FUB_API_KEY = "test-key";
  const net = installFetch();
  try {
    const result = await sendHomeownerActivity(
      "email-click",
      { email: "seller@example.com" },
      "Email: Your Las Vegas home, my latest estimate",
      { emailKind: "home-value" },
    );
    assert.equal(result.sent, true);
    const posted = events(net.calls);
    assert.equal(posted.length, 1);
    assert.equal(posted[0].body.type, "General Inquiry");
    assert.equal(posted[0].body.source, "Home Value Email");
    assert.deepEqual(posted[0].body.person.tags, ["Homeowner Activity", "Email Click"]);
    assert.equal(
      posted[0].body.message,
      "Clicked through from a home value email\nEmail: Your Las Vegas home, my latest estimate",
    );
  } finally {
    net.restore();
    if (prevKey === undefined) delete process.env.FUB_API_KEY;
    else process.env.FUB_API_KEY = prevKey;
  }
});

await test("each guide offer click posts that guide's own name, not a home value label", async () => {
  assert.ok(guideOffers.length >= 8, `expected every gated guide in the catalog, got ${guideOffers.length}`);
  const seen = new Set();
  for (const offer of guideOffers) {
    assert.ok(offer.slug, "guide offer needs a slug");
    assert.ok(offer.name, `${offer.slug} needs a name`);
    assert.ok(offer.emailSubject, `${offer.slug} needs an email subject`);
    assert.equal(seen.has(offer.slug), false, `duplicate guide slug ${offer.slug}`);
    seen.add(offer.slug);

    const kind = `guide-${offer.slug}`;
    const spec = emailClickSpec(kind);
    assert.equal(spec.skip, false, kind);
    assert.equal(spec.type, "General Inquiry", kind);
    assert.equal(spec.source, `${offer.name} Guide Email`, kind);
    assert.equal(
      spec.label,
      `Clicked the ${offer.name} guide download (${offer.emailSubject} email)`,
      kind,
    );
    assert.deepEqual(spec.tags, ["Email Click"], kind);
    assert.equal(spec.tags.includes("Homeowner Activity"), false, kind);
    assert.doesNotMatch(spec.source, /Home Value/i, kind);
    assert.doesNotMatch(spec.label, /home value/i, kind);

    const prevKey = process.env.FUB_API_KEY;
    process.env.FUB_API_KEY = "test-key";
    const net = installFetch();
    try {
      const result = await sendHomeownerActivity(
        "email-click",
        { email: "buyer@example.com", firstName: "Test" },
        `Email: ${offer.emailSubject}`,
        { emailKind: kind },
      );
      assert.equal(result.sent, true, kind);
      const posted = events(net.calls);
      assert.equal(posted.length, 1, kind);
      assert.equal(posted[0].body.type, "General Inquiry", kind);
      assert.equal(posted[0].body.source, `${offer.name} Guide Email`, kind);
      assert.deepEqual(posted[0].body.person.tags, ["Email Click"], kind);
      assert.equal(
        posted[0].body.message,
        `Clicked the ${offer.name} guide download (${offer.emailSubject} email)\nEmail: ${offer.emailSubject}`,
        kind,
      );
    } finally {
      net.restore();
      if (prevKey === undefined) delete process.env.FUB_API_KEY;
      else process.env.FUB_API_KEY = prevKey;
    }
  }
  for (const slug of [
    "relocation",
    "summerlin",
    "gated",
    "vegasvsphoenix",
    "investor",
    "boulder",
    "newconstruction",
    "burned",
  ]) {
    assert.ok(seen.has(slug), `catalog missing guide slug ${slug}`);
  }
});

await test("email kind is read from the Resend tag, and a matching guide download link is only a fallback", () => {
  assert.deepEqual(resendEmailKindTags("guide-vegasvsphoenix"), [
    { name: EMAIL_KIND_TAG, value: "guide-vegasvsphoenix" },
  ]);
  assert.equal(
    emailKindFromClick({ tags: { [EMAIL_KIND_TAG]: "guide-summerlin" }, link: "https://example.com" }),
    "guide-summerlin",
  );
  const vegas = guideOffers.find((offer) => offer.slug === "vegasvsphoenix");
  assert.ok(vegas);
  assert.equal(emailKindFromClick({ link: vegas.pdfUrls[0] }), "guide-vegasvsphoenix");
  const summerlin = guideOffers.find((offer) => offer.slug === "summerlin");
  assert.ok(summerlin);
  assert.equal(emailKindFromClick({ link: summerlin.pdfUrls[0] }), "guide-summerlin");
  assert.equal(emailKindFromClick({}), "home-value");
  assert.equal(
    emailKindFromClick({
      tags: { [EMAIL_KIND_TAG]: "home-value" },
      link: vegas.pdfUrls[0],
    }),
    "home-value",
  );
});

await test("an unknown or untagged guide click is labeled Guide Email, never Home Value Email", async () => {
  const unknown = emailClickSpec("guide-future-neighborhood");
  assert.equal(unknown.source, "Guide Email");
  assert.equal(unknown.tags.includes("Homeowner Activity"), false);
  assert.doesNotMatch(unknown.source, /Home Value/i);
  assert.doesNotMatch(unknown.label, /home value/i);

  assert.equal(
    emailKindFromClick({ tags: { [EMAIL_KIND_TAG]: "guide-future-neighborhood" } }),
    "guide-future-neighborhood",
  );
  assert.equal(
    emailKindFromClick({ link: "https://guide.therolandteam.com/future-neighborhood" }),
    "guide-unknown",
  );
  assert.equal(
    emailKindFromClick({ link: "https://drive.google.com/uc?export=download&id=futureGuidePdfId" }),
    "guide-unknown",
  );

  const prevKey = process.env.FUB_API_KEY;
  process.env.FUB_API_KEY = "test-key";
  const net = installFetch();
  try {
    const result = await forwardEmailClick({
      email: "buyer@example.com",
      subject: "Your future neighborhood guide",
      link: "https://guide.therolandteam.com/future-neighborhood",
    });
    assert.equal(result.sent, true);
    const posted = events(net.calls);
    assert.equal(posted.length, 1);
    assert.equal(posted[0].body.source, "Guide Email");
    assert.deepEqual(posted[0].body.person.tags, ["Email Click"]);
    assert.doesNotMatch(JSON.stringify(posted[0].body), /Home Value Email/);
    assert.doesNotMatch(JSON.stringify(posted[0].body), /Homeowner Activity/);
  } finally {
    net.restore();
    if (prevKey === undefined) delete process.env.FUB_API_KEY;
    else process.env.FUB_API_KEY = prevKey;
  }
});

await test("every guide landing page, PDF, and email template has a catalog entry", () => {
  assert.equal(typeof guideCatalogGaps, "function");
  assert.deepEqual(guideCatalogGaps(), []);
});

await test("non-homeowner email clicks do not add Homeowner Activity", () => {
  for (const kind of ["rebate", "home-alerts", "agent-lead-confirm"]) {
    const spec = emailClickSpec(kind);
    assert.equal(spec.skip, false, kind);
    assert.equal(spec.tags.includes("Homeowner Activity"), false, kind);
    assert.doesNotMatch(spec.source, /Home Value/i, kind);
  }
  const cash = emailClickSpec("cash-offer");
  assert.equal(cash.source, "Cash Offer Email");
  assert.deepEqual(cash.tags, ["Homeowner Activity", "Email Click"]);
  assert.equal(emailClickSpec("internal").skip, true);
});

await test("a tagged guide click is forwarded from the send tag, not as a home value email", async () => {
  const offer = guideOffers.find((item) => item.slug === "vegasvsphoenix");
  assert.ok(offer);
  const prevKey = process.env.FUB_API_KEY;
  process.env.FUB_API_KEY = "test-key";
  const net = installFetch();
  try {
    const result = await forwardEmailClick({
      email: "test.vegas@example.com",
      subject: offer.emailSubject,
      link: offer.pdfUrls[0],
      tags: { [EMAIL_KIND_TAG]: "guide-vegasvsphoenix" },
    });
    assert.equal(result.sent, true);
    const posted = events(net.calls);
    assert.equal(posted.length, 1);
    assert.equal(posted[0].body.source, `${offer.name} Guide Email`);
    assert.equal(posted[0].body.type, "General Inquiry");
    assert.deepEqual(posted[0].body.person.tags, ["Email Click"]);
    assert.match(posted[0].body.message, /Vegas or Phoenix/);
    assert.doesNotMatch(posted[0].body.message, /home value email/i);
    assert.doesNotMatch(JSON.stringify(posted[0].body), /Home Value Email/);
  } finally {
    net.restore();
    if (prevKey === undefined) delete process.env.FUB_API_KEY;
    else process.env.FUB_API_KEY = prevKey;
  }
});

await test("an untagged home value click stays labeled as a home value email", async () => {
  const prevKey = process.env.FUB_API_KEY;
  process.env.FUB_API_KEY = "test-key";
  const net = installFetch();
  try {
    const result = await forwardEmailClick({
      email: "seller@example.com",
      subject: "Your Las Vegas home, my latest estimate",
      link: "https://home.therolandteam.com/dashboard/abc",
    });
    assert.equal(result.sent, true);
    const posted = events(net.calls);
    assert.equal(posted.length, 1);
    assert.equal(posted[0].body.source, "Home Value Email");
    assert.deepEqual(posted[0].body.person.tags, ["Homeowner Activity", "Email Click"]);
    assert.match(posted[0].body.message, /Clicked through from a home value email/);
  } finally {
    net.restore();
    if (prevKey === undefined) delete process.env.FUB_API_KEY;
    else process.env.FUB_API_KEY = prevKey;
  }
});

await test("the Resend webhook forwards clicks through the email-kind helper", () => {
  const src = readFileSync(new URL("../../src/app/api/webhooks/resend/route.ts", import.meta.url), "utf8");
  assert.match(src, /forwardEmailClick/);
  assert.doesNotMatch(src, /sendHomeownerActivity\("email-click"/);
});

await test("every customer email sender stamps an explicit email_kind tag", () => {
  const files = [
    ["../../src/lib/guides/email.ts", /resendEmailKindTags\(\s*(?:guideEmailKind\(|[\"']guide-)/],
    ["../../src/lib/homeowners/email.ts", /resendEmailKindTags\(\s*[\"'](?:home-value|cash-offer)/],
    ["../../src/lib/rebate/email.ts", /resendEmailKindTags\(\s*[\"']rebate[\"']\)/],
    ["../../src/lib/ruuster/send.ts", /resendEmailKindTags\(\s*[\"']home-alerts[\"']\)/],
    ["../../src/lib/agentLead/sendConfirmEmail.ts", /resendEmailKindTags\(\s*[\"']agent-lead-confirm[\"']\)/],
    ["../../src/lib/homeowners/agentAlert.ts", /resendEmailKindTags\(\s*[\"']internal[\"']\)/],
    ["../../src/lib/reports/daily.ts", /resendEmailKindTags\(\s*[\"']internal[\"']\)/],
  ];
  for (const [rel, pattern] of files) {
    const src = readFileSync(new URL(rel, import.meta.url), "utf8");
    assert.match(src, pattern, rel);
  }
  const guides = readFileSync(new URL("../../src/lib/guides/email.ts", import.meta.url), "utf8");
  assert.doesNotMatch(guides, /resendEmailKindTags\(\s*[\"']guide-/);
  assert.doesNotMatch(guides, /guideEmailKind\(\s*[\"'][a-z]+[\"']\s*\)/);
  for (const offer of guideOffers) {
    assert.match(
      guides,
      new RegExp(`guideEmailKind\\(\\s*(?:guideOfferBySlug\\(\\s*)?[A-Za-z0-9_.]+`),
      offer.slug,
    );
    assert.match(guides, /guideOfferBySlug|guideOffers/, offer.slug);
  }
});

await test("contributor docs explain how to add a guide without shipping it unlabeled", () => {
  const readme = readFileSync(new URL("../../README.md", import.meta.url), "utf8");
  assert.match(readme, /guideOffers\.ts/);
  assert.match(readme, /email_kind/);
  assert.match(readme, /npm run fub-activity:test/);
});

await test("deliverability writes do nothing without an email or an API key", async () => {
  const prev = process.env.FUB_API_KEY;
  delete process.env.FUB_API_KEY;
  const net = installFetch();
  try {
    const missing = await sendHomeownerActivity("email-bounce", { email: "" });
    assert.deepEqual(missing, { sent: false, reason: "missing_email" });
    process.env.FUB_API_KEY = "";
    const unconfigured = await sendHomeownerActivity("email-bounce", { email: "a@example.com" });
    assert.deepEqual(unconfigured, { sent: false, reason: "not_configured" });
    assert.equal(net.calls.length, 0);
  } finally {
    net.restore();
    if (prev === undefined) delete process.env.FUB_API_KEY;
    else process.env.FUB_API_KEY = prev;
  }
});

console.log(`\n${passed} passed`);
