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
  const suppression = readFileSync(new URL("../../src/lib/engine/suppression.ts", import.meta.url), "utf8");
  const sync = readFileSync(new URL("../../src/app/api/cron/fub-suppress-sync/route.ts", import.meta.url), "utf8");
  assert.match(suppression, /"Bounced, Unsubscribed, Complained, Do Not Email"/);
  assert.match(seller, /fubSuppressTags/);
  assert.match(seller, /isSuppressedInFub/);
  assert.match(sync, /suppressTags\(\)/);
  assert.match(seller, /if \(isSuppressedInFub\(person\)\) return skip\("suppressed in FUB/);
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
