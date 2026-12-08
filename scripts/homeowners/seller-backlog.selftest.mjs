#!/usr/bin/env node
/**
 * Seller backlog drip policy. No network, no database, no email.
 *
 *   npm run seller-backlog:test
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  backlogDailyBudget,
  backlogEmailBlockReason,
  backlogMode,
  backlogPauseReason,
  backlogStageBlockReason,
  backlogTickLimit,
  claimSellerLane,
  pacificParts,
  readBacklogConfig,
  releaseSellerLane,
} from "../../src/lib/homeowners/sellerBacklog.ts";
import { homeownerStore } from "../../src/lib/homeowners/store.ts";
import { maybeSendSellerReport } from "../../src/lib/homeowners/sellerAuto.ts";
import { personToHomeowner } from "../../src/lib/homeowners/fubMap.ts";
import { normalizeZip } from "../../src/lib/homeowners/zip.ts";

let passed = 0;

function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed++;
      console.log(`ok  ${name}`);
    });
}

function atPacificHour(hour) {
  const base = new Date("2026-12-08T18:00:00Z");
  const current = pacificParts(base).hour;
  return new Date(base.getTime() + (hour - current) * 3_600_000);
}

const defaults = readBacklogConfig({});

await test("defaults stay off and start at 25/day", () => {
  assert.equal(defaults.enabled, false);
  assert.equal(defaults.startPerDay, 25);
  assert.equal(defaults.maxPerDay, 100);
  assert.equal(defaults.weeklyGrowth, 1.25);
  assert.equal(defaults.startDate, null);
  assert.equal(defaults.startHour, 9);
  assert.equal(defaults.endHour, 17);
  assert.equal(defaults.bouncePause, 0.02);
  assert.equal(defaults.complaintPause, 0.001);
  assert.equal(defaults.pauseWindowDays, 7);
  assert.equal(defaults.pauseMinSent, 20);
  assert.deepEqual(defaults.skipStages, []);
});

await test("ramp holds the start rate until a start date, then grows weekly and caps", () => {
  const now = atPacificHour(10);
  const today = pacificParts(now).day;
  const held = backlogDailyBudget(now, { ...defaults, startDate: null });
  assert.equal(held.week, 0);
  assert.equal(held.budget, 25);

  const week0 = backlogDailyBudget(now, { ...defaults, startDate: today });
  assert.equal(week0.week, 0);
  assert.equal(week0.budget, 25);

  const [y, m, d] = today.split("-").map(Number);
  const start = new Date(Date.UTC(y, m - 1, d - 14)).toISOString().slice(0, 10);
  const week2 = backlogDailyBudget(now, { ...defaults, startDate: start });
  assert.equal(week2.week, 2);
  assert.equal(week2.budget, Math.round(25 * 1.25 * 1.25));

  const ancient = backlogDailyBudget(now, { ...defaults, startDate: "2020-01-01", maxPerDay: 100 });
  assert.equal(ancient.budget, 100);
});

await test("ticks spread the day across business hours and do not burst", () => {
  const early = backlogTickLimit({
    now: atPacificHour(3),
    dailyBudget: 25,
    alreadySent: 0,
    startHour: 9,
    endHour: 17,
  });
  assert.equal(early.send, 0);
  assert.equal(early.reason, "outside-hours");

  const open = backlogTickLimit({
    now: atPacificHour(9),
    dailyBudget: 25,
    alreadySent: 0,
    startHour: 9,
    endHour: 17,
  });
  assert.equal(open.reason, "ok");
  assert.equal(open.send, 3);

  const catchup = backlogTickLimit({
    now: atPacificHour(16),
    dailyBudget: 25,
    alreadySent: 0,
    startHour: 9,
    endHour: 17,
  });
  assert.ok(catchup.send <= 4, `burst of ${catchup.send}`);
  assert.equal(catchup.send, 4);

  let sent = 0;
  for (let hour = 9; hour < 17; hour++) {
    const tick = backlogTickLimit({
      now: atPacificHour(hour),
      dailyBudget: 25,
      alreadySent: sent,
      startHour: 9,
      endHour: 17,
    });
    sent += tick.send;
  }
  assert.equal(sent, 25);
});

await test("pause when bounce or complaint rate exceeds the window threshold", () => {
  const cfg = { bouncePause: 0.02, complaintPause: 0.001, pauseMinSent: 20 };
  assert.equal(backlogPauseReason({ sent: 19, bounces: 10, complaints: 5 }, cfg), null);
  assert.equal(backlogPauseReason({ sent: 100, bounces: 2, complaints: 0 }, cfg), null);
  assert.match(backlogPauseReason({ sent: 100, bounces: 3, complaints: 0 }, cfg) ?? "", /bounce/i);
  assert.equal(backlogPauseReason({ sent: 1000, bounces: 0, complaints: 1 }, cfg), null);
  assert.match(backlogPauseReason({ sent: 1000, bounces: 0, complaints: 2 }, cfg) ?? "", /complaint/i);
});

await test("skips role, disposable, and bad-status addresses", () => {
  assert.equal(backlogEmailBlockReason("jane@gmail.com"), null);
  assert.match(backlogEmailBlockReason("info@therolandteam.com") ?? "", /role/i);
  assert.match(backlogEmailBlockReason("Office+list@example.com") ?? "", /role/i);
  assert.match(backlogEmailBlockReason("a@mailinator.com") ?? "", /disposable/i);
  assert.match(backlogEmailBlockReason("not-an-email") ?? "", /invalid/i);
  assert.match(backlogEmailBlockReason("jane@gmail.com", "Invalid") ?? "", /status/i);
  assert.equal(backlogEmailBlockReason("jane@gmail.com", "Valid"), null);
});

await test("stage skip list is opt-in", () => {
  assert.equal(backlogStageBlockReason("Closed", []), null);
  assert.match(backlogStageBlockReason("Trash", ["Trash", "Agent"]) ?? "", /stage/i);
  assert.equal(backlogStageBlockReason("Lead", ["Trash"]), null);
});

await test("backlog claims a separate counter from the new-lead cap", async () => {
  const calls = [];
  const store = {
    async claimSellerSend() {
      calls.push("new");
      return true;
    },
    async claimSellerBacklogSend() {
      calls.push("backlog");
      return true;
    },
    async releaseSellerSend() {
      calls.push("release-new");
    },
    async releaseSellerBacklogSend() {
      calls.push("release-backlog");
    },
  };
  assert.equal(await claimSellerLane(store, "backlog", 25), true);
  assert.equal(await claimSellerLane(store, "new", 40), true);
  await releaseSellerLane(store, "backlog");
  await releaseSellerLane(store, "new");
  assert.deepEqual(calls, ["backlog", "new", "release-backlog", "release-new"]);

  const live = homeownerStore();
  const before = await live.sellerBacklogSentToday();
  assert.equal(await live.claimSellerBacklogSend(1000), true);
  assert.equal(await live.sellerBacklogSentToday(), before + 1);
  assert.equal(await live.claimSellerSend(100000), true);
  await live.releaseSellerSend();
  await live.releaseSellerBacklogSend();
  assert.equal(await live.sellerBacklogSentToday(), before);
});

await test("delivery signals do not pause below the sample and do record", async () => {
  const store = homeownerStore();
  const before = await store.emailSignalWindow(7);
  await store.recordEmailSignal("sent");
  await store.recordEmailSignal("bounce");
  const after = await store.emailSignalWindow(7);
  assert.equal(after.sent, before.sent + 1);
  assert.equal(after.bounces, before.bounces + 1);
  assert.equal(after.complaints, before.complaints);
});

function seller(overrides = {}) {
  return {
    id: "backlog-test-1",
    firstName: "Pat",
    lastName: "Seller",
    tags: ["Seller"],
    created: "2020-01-01T00:00:00Z",
    stage: "Lead",
    emails: [{ value: "pat.seller@gmail.com", status: "Valid" }],
    addresses: [{ street: "10 Quiet Ridge Ave", city: "Henderson", state: "NV", code: "89052" }],
    ...overrides,
  };
}

const saved = {
  FUB_API_KEY: process.env.FUB_API_KEY,
  HOMEOWNER_EMAIL_ENABLED: process.env.HOMEOWNER_EMAIL_ENABLED,
};

await test("backlog dry-run skips bad emails and already-sent, and ignores lead age", async () => {
  process.env.FUB_API_KEY = "test-key";
  process.env.HOMEOWNER_EMAIL_ENABLED = "true";

  const role = await maybeSendSellerReport(
    seller({ emails: [{ value: "info@gmail.com" }] }),
    { manual: true, dryRun: true, lane: "backlog" },
  );
  assert.equal(role.status, "skipped");
  assert.match(role.reason ?? "", /role/i);

  const sent = await maybeSendSellerReport(
    seller({ tags: ["Seller", "Home Report Sent"] }),
    { manual: true, dryRun: true, lane: "backlog" },
  );
  assert.equal(sent.status, "skipped");
  assert.match(sent.reason ?? "", /already sent/i);

  const old = await maybeSendSellerReport(seller(), {
    manual: true,
    dryRun: true,
    lane: "backlog",
  });
  assert.equal(old.status, "would-send");

  const notNew = await maybeSendSellerReport(seller({ id: "backlog-test-2" }), {
    manual: false,
    dryRun: true,
  });
  assert.equal(notNew.status, "skipped");
  assert.match(notNew.reason ?? "", /new lead/i);

  const record = personToHomeowner(seller({ id: "backlog-test-3" }));
  assert.ok(record);
  await homeownerStore().upsertContacts([record]);
  await homeownerStore().unsubscribe(record.token);
  const unsub = await maybeSendSellerReport(seller({ id: "backlog-test-3" }), {
    manual: true,
    dryRun: true,
    lane: "backlog",
  });
  assert.equal(unsub.status, "skipped");
  assert.match(unsub.reason ?? "", /unsubscribed/i);
});

await test("backlog eligibility uses normalizeZip so a Nevada ZIP+4 still qualifies", async () => {
  process.env.FUB_API_KEY = "test-key";
  process.env.HOMEOWNER_EMAIL_ENABLED = "true";
  assert.equal(normalizeZip("89052-1234"), "89052");
  const plus4 = seller({
    id: "backlog-zip4",
    addresses: [{ street: "10 Quiet Ridge Ave", city: "Henderson", state: "NV", code: "89052-1234" }],
  });
  const record = personToHomeowner(plus4);
  assert.equal(record?.zip, "89052");
  const ok = await maybeSendSellerReport(plus4, { manual: true, dryRun: true, lane: "backlog" });
  assert.equal(ok.status, "would-send");

  const other = seller({
    id: "backlog-zip-ca",
    addresses: [{ street: "1 Market St", city: "San Francisco", state: "CA", code: "94105-1234" }],
  });
  assert.equal(personToHomeowner(other), null);
  const skipped = await maybeSendSellerReport(other, { manual: true, dryRun: true, lane: "backlog" });
  assert.equal(skipped.status, "skipped");
  assert.match(skipped.reason ?? "", /Nevada/);
});

await test("only an admin dry run may proceed while the flag is off", () => {
  assert.equal(backlogMode({ enabled: false }, { admin: false, dryRun: false }), "off");
  assert.equal(backlogMode({ enabled: false }, { admin: false, dryRun: true }), "off");
  assert.equal(backlogMode({ enabled: false }, { admin: true, dryRun: false }), "off");
  assert.equal(backlogMode({ enabled: false }, { admin: true, dryRun: true }), "run");
  assert.equal(backlogMode({ enabled: true }, { admin: false, dryRun: false }), "run");
});

await test("welcome email already carries one-click List-Unsubscribe", () => {
  const src = readFileSync(new URL("../../src/lib/homeowners/email.ts", import.meta.url), "utf8");
  const fn = src.slice(
    src.indexOf("export async function sendWelcomeEmail"),
    src.indexOf("export async function sendCashOfferEmail"),
  );
  assert.match(fn, /listUnsubscribeHeaders\(h\.token\)/);
  assert.match(fn, /text: welcomeText/);
});

if (saved.FUB_API_KEY === undefined) delete process.env.FUB_API_KEY;
else process.env.FUB_API_KEY = saved.FUB_API_KEY;
if (saved.HOMEOWNER_EMAIL_ENABLED === undefined) delete process.env.HOMEOWNER_EMAIL_ENABLED;
else process.env.HOMEOWNER_EMAIL_ENABLED = saved.HOMEOWNER_EMAIL_ENABLED;

console.log(`\n${passed} passed`);
