#!/usr/bin/env node
/**
 * Pond rotation for notifyAssignedAgent, and the cash-offer alert payload.
 * No network, no database, no email.
 *
 *   npm run pond-alert:test
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { notifyAssignedAgent, cashOfferAlertLead } from "../../src/lib/homeowners/agentAlert.ts";
import { homeownerStore } from "../../src/lib/homeowners/store.ts";

let passed = 0;

function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed++;
      console.log(`ok  ${name}`);
    });
}

const users = {
  118: { email: "karen@example.com", name: "Karen V" },
  116: { email: "resty@example.com", name: "Resty" },
  7: { email: "pat@example.com", name: "Pat Agent" },
};

function harness(person, extra = {}) {
  const sent = [];
  let rotations = 0;
  const ring = [118, 116];
  let seq = extra.seq ?? 0;
  const env = {
    AGENT_ALERTS_ENABLED: "true",
    RESEND_API_KEY: "test-key",
    ENGAGEMENT_TASK_POND_USER_IDS: extra.pondIds ?? "118,116",
    FUB_API_KEY: "test-key",
    ...(extra.env ?? {}),
  };
  const deps = {
    env,
    async findPerson() {
      return person;
    },
    async nextPondUser(ids) {
      rotations++;
      assert.deepEqual(ids, ring);
      const id = ids[seq % ids.length];
      seq++;
      return id;
    },
    async lookupUser(id) {
      return users[id] ?? { email: "", name: "" };
    },
    async send(message) {
      sent.push(message);
      return { sent: true };
    },
  };
  return {
    sent,
    rotations: () => rotations,
    notify(lead, opts = {}) {
      return notifyAssignedAgent(lead, { ...opts, deps });
    },
  };
}

const pondPerson = {
  id: "55",
  inPond: true,
  assignedUserId: 7,
  assignedEmail: "pat@example.com",
  assignedName: "Pat Agent",
};

const ownedPerson = {
  id: "56",
  inPond: false,
  assignedUserId: 7,
  assignedEmail: "pat@example.com",
  assignedName: "Pat Agent",
};

await test("alert rotation does not move the engagement-task counter", async () => {
  const store = homeownerStore();
  const task1 = await store.nextEngagementPondUser([118, 116]);
  const alert1 = await store.nextAlertPondUser([118, 116]);
  const task2 = await store.nextEngagementPondUser([118, 116]);
  const alert2 = await store.nextAlertPondUser([118, 116]);
  assert.equal(task1, 118);
  assert.equal(alert1, 118);
  assert.equal(task2, 116);
  assert.equal(alert2, 116);
});

await test("a pond lead alternates Resty and Karen and ignores the pond's assigned user", async () => {
  const h = harness(pondPerson);
  const lead = {
    firstName: "Ada",
    lastName: "Owner",
    email: "ada@example.com",
    phone: "7025550100",
    address: "10 Quiet Ridge Ave, Henderson, NV 89052",
    tags: ["Requested CMA"],
    saleTimeline: "30 days",
    message: "Condition: needs paint",
  };
  const first = await h.notify(lead, { signal: "New Home-Value Lead" });
  const second = await h.notify(lead, { force: true, signal: "Cash Offer Request" });
  assert.equal(first.sent, true);
  assert.equal(second.sent, true);
  assert.equal(h.rotations(), 2);
  assert.equal(h.sent[0].to, "karen@example.com");
  assert.equal(h.sent[1].to, "resty@example.com");
  assert.match(h.sent[0].text, /Karen V/);
  assert.match(h.sent[1].text, /Resty/);
  assert.doesNotMatch(h.sent[0].text, /Pat Agent/);
  assert.match(h.sent[0].text, /30 days/);
  assert.match(h.sent[1].text, /needs paint/);
});

await test("a lead who is not in a pond still goes to the assigned agent", async () => {
  const h = harness(ownedPerson);
  const result = await h.notify({
    firstName: "Bea",
    email: "bea@example.com",
    tags: ["List With Us"],
    address: "2 Main St",
  });
  assert.equal(result.sent, true);
  assert.equal(h.rotations(), 0);
  assert.equal(h.sent[0].to, "pat@example.com");
});

await test("a missing Follow Up Boss person keeps the team-email fallback and does not rotate", async () => {
  const h = harness(null);
  const result = await h.notify(
    { firstName: "New", email: "new@example.com", tags: ["Home Value Request"] },
    { force: true },
  );
  assert.equal(result.sent, true);
  assert.equal(h.rotations(), 0);
  assert.equal(h.sent[0].to, "mike@therolandteam.com");
});

await test("AGENT_ALERT_TO still replaces the recipient and does not consume a rotation slot", async () => {
  const h = harness(pondPerson, { env: { AGENT_ALERT_TO: "owner@example.com" } });
  const result = await h.notify(
    { firstName: "Ada", email: "ada@example.com", tags: ["Cash Offer"], address: "10 Quiet Ridge Ave" },
    { force: true },
  );
  assert.equal(result.sent, true);
  assert.equal(h.rotations(), 0);
  assert.equal(h.sent[0].to, "owner@example.com");
  assert.match(h.sent[0].text, /Pat Agent/);
});

await test("an empty pond list falls back to the assigned agent", async () => {
  const h = harness(pondPerson, { pondIds: "" });
  const result = await h.notify({
    firstName: "Ada",
    email: "ada@example.com",
    tags: ["List With Us"],
  });
  assert.equal(result.sent, true);
  assert.equal(h.rotations(), 0);
  assert.equal(h.sent[0].to, "pat@example.com");
});

await test("a pond user with no email falls back to the assigned agent", async () => {
  const h = harness(pondPerson);
  h.notify; // keep harness
  const sent = [];
  const result = await notifyAssignedAgent(
    { firstName: "Ada", email: "ada@example.com", tags: ["Requested CMA"] },
    {
      deps: {
        env: {
          AGENT_ALERTS_ENABLED: "true",
          RESEND_API_KEY: "test-key",
          ENGAGEMENT_TASK_POND_USER_IDS: "118,116",
        },
        async findPerson() {
          return pondPerson;
        },
        async nextPondUser() {
          return 118;
        },
        async lookupUser() {
          return { email: "", name: "Karen V" };
        },
        async send(message) {
          sent.push(message);
          return { sent: true };
        },
      },
    },
  );
  assert.equal(result.sent, true);
  assert.equal(sent[0].to, "pat@example.com");
});

await test("cash offer alert carries timeframe, condition, address, and contact details", () => {
  const lead = cashOfferAlertLead({
    firstName: "Ada",
    lastName: "Owner",
    email: "ada@example.com",
    phone: "7025550100",
    address: "10 Quiet Ridge Ave",
    city: "Henderson",
    state: "NV",
    zip: "89052",
    timeframe: "30 days",
    condition: "needs paint",
  });
  assert.equal(lead.email, "ada@example.com");
  assert.equal(lead.phone, "7025550100");
  assert.equal(lead.address, "10 Quiet Ridge Ave, Henderson, NV, 89052");
  assert.equal(lead.saleTimeline, "30 days");
  assert.match(lead.message, /Timeframe: 30 days/);
  assert.match(lead.message, /Condition: needs paint/);
  assert.ok(lead.tags.includes("Cash Offer"));
});

await test("the cash offer route alerts after the CRM write and cannot fail the request", () => {
  const src = readFileSync(new URL("../../src/app/api/homeowners/cash-offer/route.ts", import.meta.url), "utf8");
  const sendAt = src.indexOf("await sendFubLead");
  const alertAt = src.indexOf("await notifyAssignedAgent");
  assert.ok(sendAt > 0 && alertAt > sendAt);
  const alert = src.slice(alertAt - 80, alertAt + 240);
  assert.match(alert, /try/);
  assert.match(src, /force:\s*true/);
  assert.match(src, /cashOfferAlertLead/);
});

console.log(`\n${passed} passed`);
