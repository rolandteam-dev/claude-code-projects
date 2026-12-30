#!/usr/bin/env node
/**
 * Shared Resend webhook: HomeAlerts bounce/complaint totals ignore other mail.
 * No network. Signs payloads with a test secret.
 *
 *   node --experimental-strip-types --import ./scripts/agent-lead/register.mjs scripts/ruuster/webhook.selftest.mjs
 */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { POST } from "../../src/app/api/webhooks/resend/route.ts";
import { isHomeAlertsResendEvent } from "../../src/lib/ruuster/signals.ts";
import { memoryRuusterStore, resetMemoryRuusterStore } from "../../src/lib/ruuster/store.ts";

const SECRET = `whsec_${Buffer.from("homealerts-webhook-test-key").toString("base64")}`;

let passed = 0;
const cases = [];
function test(name, fn) {
  cases.push([name, fn]);
}

async function run() {
  for (const [name, fn] of cases) {
    try {
      await fn();
      passed++;
      console.log(`ok  ${name}`);
    } catch (e) {
      console.error(`FAIL ${name}\n`, e);
      process.exitCode = 1;
    }
  }
  console.log(`${passed}/${cases.length} passed${process.exitCode ? ", some FAILED" : ""}`);
}

function sign(id, timestamp, body) {
  const key = Buffer.from(SECRET.replace(/^whsec_/, ""), "base64");
  const sig = createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64");
  return `v1,${sig}`;
}

async function postEvent(payload) {
  const body = JSON.stringify(payload);
  const id = "msg_test";
  const timestamp = String(Math.floor(Date.now() / 1000));
  const req = new Request("https://home.therolandteam.com/api/webhooks/resend", {
    method: "POST",
    headers: {
      "svix-id": id,
      "svix-timestamp": timestamp,
      "svix-signature": sign(id, timestamp, body),
    },
    body,
  });
  const res = await POST(req);
  return { status: res.status, json: await res.json() };
}

test("HomeAlerts mail is recognized by tag, then by sending domain when untagged", () => {
  assert.equal(
    isHomeAlertsResendEvent({
      from: "Alex Agent <alerts@mail.therolandteam.com>",
      tags: { email_kind: "home-alerts" },
    }),
    true,
  );
  assert.equal(
    isHomeAlertsResendEvent({
      from: "Mike Roland <mike@therolandteam.com>",
      tags: { email_kind: "home-value" },
    }),
    false,
  );
  assert.equal(
    isHomeAlertsResendEvent({
      from: "Mike Roland <mike@therolandteam.com>",
      tags: [{ name: "email_kind", value: "home-alerts" }],
    }),
    true,
  );
  assert.equal(
    isHomeAlertsResendEvent({
      from: "Alex Agent <alerts@mail.therolandteam.com>",
    }),
    true,
  );
  assert.equal(
    isHomeAlertsResendEvent({
      from: "Mike Roland <mike@therolandteam.com>",
    }),
    false,
  );
  assert.equal(
    isHomeAlertsResendEvent({
      from: "Alex Agent <alerts@mail.therolandteam.com>",
      tags: { email_kind: "home-value" },
    }),
    false,
  );
});

test("a main-domain bounce still suppresses HomeAlerts but does not count toward its stats", async () => {
  resetMemoryRuusterStore();
  process.env.RESEND_WEBHOOK_SECRET = SECRET;
  process.env.HOMEOWNER_STORE = "memory";
  process.env.RUUSTER_STORE = "memory";
  delete process.env.FUB_API_KEY;

  const before = await memoryRuusterStore.stats();
  const result = await postEvent({
    type: "email.bounced",
    data: {
      from: "Mike Roland <mike@therolandteam.com>",
      to: ["homeowner@example.com"],
      subject: "Your home value",
      tags: { email_kind: "home-value" },
      bounce: { type: "Permanent" },
    },
  });
  assert.equal(result.status, 200);
  assert.equal(result.json.ok, true);
  const after = await memoryRuusterStore.stats();
  assert.equal(after.bounces, before.bounces);
  assert.equal(await memoryRuusterStore.suppressionReason("homeowner@example.com"), "bounce");
});

test("a HomeAlerts bounce counts toward HomeAlerts stats", async () => {
  resetMemoryRuusterStore();
  process.env.RESEND_WEBHOOK_SECRET = SECRET;
  process.env.HOMEOWNER_STORE = "memory";
  process.env.RUUSTER_STORE = "memory";
  delete process.env.FUB_API_KEY;

  const result = await postEvent({
    type: "email.bounced",
    data: {
      from: "Alex Agent <alerts@mail.therolandteam.com>",
      to: ["buyer@example.com"],
      subject: "A Henderson home for you",
      tags: { email_kind: "home-alerts" },
      bounce: { type: "Permanent" },
    },
  });
  assert.equal(result.status, 200);
  const stats = await memoryRuusterStore.stats();
  assert.equal(stats.bounces, 1);
  assert.equal(await memoryRuusterStore.suppressionReason("buyer@example.com"), "bounce");
});

test("a HomeAlerts complaint counts, and a guide complaint does not", async () => {
  resetMemoryRuusterStore();
  process.env.RESEND_WEBHOOK_SECRET = SECRET;
  process.env.HOMEOWNER_STORE = "memory";
  process.env.RUUSTER_STORE = "memory";
  delete process.env.FUB_API_KEY;

  const other = await postEvent({
    type: "email.complained",
    data: {
      from: "Mike Roland <mike@therolandteam.com>",
      to: ["reader@example.com"],
      tags: { email_kind: "guide-relocation" },
    },
  });
  assert.equal(other.status, 200);
  assert.equal((await memoryRuusterStore.stats()).complaints, 0);

  const alerts = await postEvent({
    type: "email.complained",
    data: {
      from: "Mike Roland <alerts@mail.therolandteam.com>",
      to: ["buyer@example.com"],
      tags: { email_kind: "home-alerts" },
    },
  });
  assert.equal(alerts.status, 200);
  assert.equal((await memoryRuusterStore.stats()).complaints, 1);
});

test("a content click on other mail is still accepted", async () => {
  process.env.RESEND_WEBHOOK_SECRET = SECRET;
  delete process.env.FUB_API_KEY;
  const result = await postEvent({
    type: "email.clicked",
    data: {
      from: "Mike Roland <mike@therolandteam.com>",
      to: ["homeowner@example.com"],
      subject: "Your home value",
      tags: { email_kind: "home-value" },
      click: { link: "https://home.therolandteam.com/dashboard/example" },
    },
  });
  assert.equal(result.status, 200);
  assert.equal(result.json.ok, true);
});

await run();
