#!/usr/bin/env node
/**
 * FUB Unsubscribed tag + link-scanner click window. No network, no database,
 * no email.
 *
 *   npm run unsub-scanner:test
 */
import assert from "node:assert/strict";
import { personForStore } from "../../src/lib/homeowners/fubMap.ts";
import { skipFubUnsubscribed } from "../../src/lib/homeowners/digestSelect.ts";
import {
  FUB_UNSUBSCRIBED_TAG,
  hasFubUnsubscribedTag,
} from "../../src/lib/homeowners/fubUnsubscribed.ts";
import { handleDashboardView } from "../../src/lib/homeowners/dashboardView.ts";
import {
  SCANNER_CLICK_WINDOW_SECONDS,
  isLikelyScannerClick,
} from "../../src/lib/homeowners/scannerWindow.ts";
import { homeownerStore } from "../../src/lib/homeowners/store.ts";
import { forwardEmailClick } from "../../src/lib/email/forwardClick.ts";

let passed = 0;
const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

function person(overrides = {}) {
  return {
    id: 84928,
    firstName: "Matthew",
    lastName: "Olmstead",
    emails: [{ value: "matthew.unsub@examplemail.test" }],
    phones: [],
    addresses: [{ street: "100 Test Ave", city: "Las Vegas", state: "NV", code: "89134" }],
    tags: [],
    ...overrides,
  };
}

function homeowner(overrides = {}) {
  const now = new Date().toISOString();
  return {
    id: "h-scan",
    token: "tok-scan",
    firstName: "Scan",
    lastName: "Lead",
    email: "scan.lead@examplemail.test",
    phone: "7025550100",
    address: "200 Scanner St",
    city: "Henderson",
    state: "NV",
    zip: "89052",
    subscribed: true,
    source: "fub",
    fubPersonId: "90001",
    createdAt: now,
    updatedAt: now,
    estimates: [],
    views: [],
    lastEmailedAt: now,
    emailCount: 1,
    ...overrides,
  };
}

function mockFetch() {
  const calls = [];
  const prev = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const href = String(url);
    const method = String(init.method ?? "GET").toUpperCase();
    let body = null;
    if (typeof init.body === "string") {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    calls.push({ href, method, body });
    if (href.includes("/v1/people/") && method === "GET") {
      return new Response(JSON.stringify({ id: 90001, assignedUserId: 7, assignedPondId: 0 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (href.includes("/v1/people?") && method === "GET") {
      return new Response(JSON.stringify({ people: [{ id: 90001, assignedUserId: 7 }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (href.includes("/v1/tasks") && method === "POST") {
      return new Response(JSON.stringify({ id: 1 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (href.includes("/v1/events") && method === "POST") {
      return new Response(JSON.stringify({ id: 1 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  return {
    calls,
    restore() {
      globalThis.fetch = prev;
    },
  };
}

function fubWrites(calls) {
  return calls.filter((c) => c.method === "POST" && /followupboss\.com/.test(c.href));
}

test("Unsubscribed tag match is case-insensitive", () => {
  assert.equal(FUB_UNSUBSCRIBED_TAG, "Unsubscribed");
  assert.equal(hasFubUnsubscribedTag({ tags: ["Unsubscribed"] }), true);
  assert.equal(hasFubUnsubscribedTag({ tags: ["unsubscribed"] }), true);
  assert.equal(hasFubUnsubscribedTag({ tags: ["UNSUBSCRIBED"] }), true);
  assert.equal(hasFubUnsubscribedTag({ tags: [" Homeowner Activity ", "Unsubscribed"] }), true);
  assert.equal(hasFubUnsubscribedTag({ tags: ["Bounced"] }), false);
  assert.equal(hasFubUnsubscribedTag({ tags: [] }), false);
});

test("FUB map marks an Unsubscribed contact as not subscribed", () => {
  const tagged = personForStore(person({ tags: ["unsubscribed"] }));
  assert.ok(tagged);
  assert.equal(tagged.subscribed, false);
  const open = personForStore(person({ tags: ["Buyer"] }));
  assert.ok(open);
  assert.equal(open.subscribed, true);
});

test("tagged lead is excluded from digest selection", async () => {
  const store = homeownerStore();
  const tagged = personForStore(person({ id: 84928, tags: ["Unsubscribed"] }));
  assert.ok(tagged);
  tagged.lastEmailedAt = new Date(Date.now() - 14 * 86_400_000).toISOString();
  await store.upsertContacts([tagged]);
  const due = await store.listDueForEmail(7, 500);
  assert.equal(
    due.some((h) => h.fubPersonId === "84928" || h.email === "matthew.unsub@examplemail.test"),
    false,
    "Unsubscribed tag must keep the lead out of listDueForEmail",
  );

  const stillSubscribed = homeowner({
    token: "tok-still-sub",
    email: "still.tagged@examplemail.test",
    fubPersonId: "84928",
    subscribed: true,
    lastEmailedAt: new Date(Date.now() - 14 * 86_400_000).toISOString(),
  });
  const open = homeowner({
    token: "tok-open",
    email: "open.lead@examplemail.test",
    fubPersonId: "100",
    subscribed: true,
    lastEmailedAt: new Date(Date.now() - 14 * 86_400_000).toISOString(),
  });
  const skipped = skipFubUnsubscribed([stillSubscribed, open], {
    emails: new Set(["still.tagged@examplemail.test"]),
    personIds: new Set(["84928"]),
  });
  assert.deepEqual(
    skipped.kept.map((h) => h.token),
    ["tok-open"],
  );
  assert.equal(skipped.skipped[0]?.fubPersonId, "84928");
});

test("sync unsubscribes on the tag and never re-subscribes when the tag is absent", async () => {
  const store = homeownerStore();
  const first = personForStore(person({ id: 77001, emails: [{ value: "keep.sub@examplemail.test" }], tags: [] }));
  assert.ok(first);
  await store.upsertContacts([first]);
  const before = await store.getByToken(first.token);
  assert.equal(before?.subscribed, true);

  const tagged = personForStore(
    person({ id: 77001, emails: [{ value: "keep.sub@examplemail.test" }], tags: ["Unsubscribed"] }),
  );
  assert.ok(tagged);
  await store.upsertContacts([tagged]);
  const afterTag = await store.getByToken(first.token);
  assert.equal(afterTag?.subscribed, false);

  const untagged = personForStore(person({ id: 77001, emails: [{ value: "keep.sub@examplemail.test" }], tags: [] }));
  assert.ok(untagged);
  assert.equal(untagged.subscribed, true);
  await store.upsertContacts([untagged]);
  const afterClear = await store.getByToken(first.token);
  assert.equal(afterClear?.subscribed, false, "removing the tag must not re-subscribe");
});

test("scanner window is 90 seconds: 30s ignored, 120s counted", () => {
  assert.equal(SCANNER_CLICK_WINDOW_SECONDS, 90);
  const sent = "2026-12-31T17:00:00.000Z";
  const t0 = Date.parse(sent);
  assert.equal(isLikelyScannerClick(sent, t0 + 30_000), true);
  assert.equal(isLikelyScannerClick(sent, t0 + 89_999), true);
  assert.equal(isLikelyScannerClick(sent, t0 + 90_000), false);
  assert.equal(isLikelyScannerClick(sent, t0 + 120_000), false);
  assert.equal(isLikelyScannerClick(undefined, t0 + 30_000), false);
});

test("home value click at 30s is ignored and at 120s is counted", async () => {
  const store = homeownerStore();
  const sentAt = new Date("2026-12-31T17:00:00.000Z");
  const row = homeowner({
    token: "tok-click",
    email: "click.lead@examplemail.test",
    lastEmailedAt: sentAt.toISOString(),
  });
  await store.upsert(row);

  const prevKey = process.env.FUB_API_KEY;
  process.env.FUB_API_KEY = "test-key";
  const net = mockFetch();
  try {
    const early = await forwardEmailClick({
      email: row.email,
      subject: "Your Las Vegas home is up about $14,200",
      link: "https://home.therolandteam.com/dashboard/tok-click",
      tags: { email_kind: "home-value" },
      now: new Date(sentAt.getTime() + 30_000),
    });
    assert.equal(early.sent, false);
    assert.equal(early.reason, "likely scanner");
    assert.equal(fubWrites(net.calls).length, 0);

    const late = await forwardEmailClick({
      email: row.email,
      subject: "Your Las Vegas home is up about $14,200",
      link: "https://home.therolandteam.com/dashboard/tok-click",
      tags: { email_kind: "home-value" },
      now: new Date(sentAt.getTime() + 120_000),
    });
    assert.equal(late.sent, true);
    const posts = fubWrites(net.calls);
    assert.equal(posts.length, 1);
    assert.equal(posts[0].body.source, "Home Value Email");
  } finally {
    net.restore();
    if (prevKey === undefined) delete process.env.FUB_API_KEY;
    else process.env.FUB_API_KEY = prevKey;
  }
});

test("dashboard view at 30s does not log FUB engagement or fire a Hot alert", async () => {
  const store = homeownerStore();
  const sentAt = new Date("2026-12-31T17:00:00.000Z");
  const daysAgo = (d) => new Date(Date.now() - d * 86_400_000).toISOString();
  const row = homeowner({
    token: "tok-view-scan",
    email: "view.scan@examplemail.test",
    lastEmailedAt: sentAt.toISOString(),
    views: [daysAgo(1), daysAgo(2), daysAgo(3)],
  });
  await store.upsert(row);

  const prev = {
    FUB_API_KEY: process.env.FUB_API_KEY,
    ENGAGEMENT_TASK_ENABLED: process.env.ENGAGEMENT_TASK_ENABLED,
    AGENT_ALERTS_ENABLED: process.env.AGENT_ALERTS_ENABLED,
    ENGAGEMENT_TASK_FALLBACK_USER_ID: process.env.ENGAGEMENT_TASK_FALLBACK_USER_ID,
  };
  process.env.FUB_API_KEY = "test-key";
  process.env.ENGAGEMENT_TASK_ENABLED = "true";
  process.env.AGENT_ALERTS_ENABLED = "true";
  process.env.ENGAGEMENT_TASK_FALLBACK_USER_ID = "7";
  const net = mockFetch();
  try {
    const early = await handleDashboardView(row.token, {
      store,
      now: new Date(sentAt.getTime() + 30_000),
    });
    assert.equal(early.ignored, "likely scanner");
    assert.equal(early.recorded, false);
    assert.equal(early.fubLogged, false);
    assert.equal(early.alertConsidered, false);
    const afterEarly = await store.getByToken(row.token);
    assert.equal(afterEarly?.views.length, 3);
    assert.equal(fubWrites(net.calls).length, 0);

    const late = await handleDashboardView(row.token, {
      store,
      now: new Date(sentAt.getTime() + 120_000),
    });
    assert.equal(late.ignored, undefined);
    assert.equal(late.recorded, true);
    assert.equal(late.alertConsidered, true);
    const afterLate = await store.getByToken(row.token);
    assert.equal(afterLate?.views.length, 4);
    const posts = fubWrites(net.calls);
    assert.ok(posts.some((c) => c.href.includes("/v1/events")), "real view must log a FUB event");
    assert.ok(posts.some((c) => c.href.includes("/v1/tasks")), "real hot view must create the Follow Up task");
  } finally {
    net.restore();
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

for (const { name, fn } of tests) {
  try {
    await fn();
    passed++;
    console.log(`ok  ${name}`);
  } catch (e) {
    console.error(`FAIL ${name}\n`, e);
    process.exitCode = 1;
  }
}
console.log(`${passed}/${tests.length} passed${process.exitCode ? ", some FAILED" : ""}`);
