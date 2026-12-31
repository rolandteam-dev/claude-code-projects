#!/usr/bin/env node
/**
 * Grokbot event posting. No network except a fake fetch.
 *
 *   npm run grokbot:test
 */
import assert from "node:assert/strict";
import { createHmac } from "crypto";
import { readFileSync } from "node:fs";
import {
  buildGrokbotBody,
  eventForLeadTags,
  grokbotSignature,
  notifyGrokbot,
  shouldNotifyHomeValueRepeat,
} from "../../src/lib/grokbot.ts";

let passed = 0;
function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed++;
      console.log(`ok  ${name}`);
    });
}

await test("signature is the hex HMAC of the exact body", () => {
  const raw = '{"idempotency_key":"rtello:requested_cma:123:2026-12-08","event":"requested_cma","fub_person_id":"123"}';
  const secret = "event-secret";
  const expected = createHmac("sha256", secret).update(raw).digest("hex");
  assert.equal(grokbotSignature(raw, secret), expected);
  assert.notEqual(grokbotSignature(raw + " ", secret), expected);
});

await test("payload is id, event, and person id, with no dollar fields", () => {
  const built = buildGrokbotBody({
    event: "requested_cma",
    fubPersonId: "35155",
    phone: "7025550100",
    sourceId: "2026-12-08",
  });
  assert.ok(built);
  assert.deepEqual(Object.keys(built.json).sort(), ["event", "fub_person_id", "idempotency_key"]);
  assert.equal(built.json.fub_person_id, "35155");
  assert.equal(built.json.phone, undefined);
  assert.equal(built.json.idempotency_key, "rtello:requested_cma:35155:2026-12-08");
  assert.equal(built.raw.includes("$"), false);
  for (const key of Object.keys(built.json)) {
    assert.doesNotMatch(key, /value|price|amount|equity|avm/i);
  }
});

await test("phone is sent only when there is no Follow Up Boss id", () => {
  const built = buildGrokbotBody({
    event: "home_value_signup",
    phone: "(702) 555-0100",
    sourceId: "tok",
  });
  assert.equal(built.json.phone, "7025550100");
  assert.equal(built.json.fub_person_id, undefined);
  assert.equal(buildGrokbotBody({ event: "home_value_signup", sourceId: "tok" }), null);
});

await test("the flag defaults off and a send needs the secret and URL", async () => {
  let calls = 0;
  const fetch = async () => {
    calls++;
    return { ok: true, status: 202 };
  };
  await notifyGrokbot(
    { event: "list_with_us", fubPersonId: "1", sourceId: "2026-12-08" },
    { env: {}, fetch },
  );
  await notifyGrokbot(
    { event: "list_with_us", fubPersonId: "1", sourceId: "2026-12-08" },
    { env: { GROKBOT_WEBHOOK_ENABLED: "true", GROKBOT_EVENTS_URL: "https://bot.example" }, fetch },
  );
  await notifyGrokbot(
    { event: "list_with_us", fubPersonId: "1", sourceId: "2026-12-08" },
    {
      env: {
        GROKBOT_WEBHOOK_ENABLED: "true",
        GROKBOT_EVENTS_URL: "https://bot.example",
        GROKBOT_WEBHOOK_SECRET: "sek",
      },
      fetch,
    },
  );
  assert.equal(calls, 1);
});

await test("a live post signs the raw body and does not throw on failure", async () => {
  let seen;
  const fetch = async (_url, init) => {
    seen = init;
    return { ok: false, status: 500 };
  };
  await notifyGrokbot(
    { event: "equity_calculator", fubPersonId: "9", sourceId: "2026-12-08" },
    {
      env: {
        GROKBOT_WEBHOOK_ENABLED: "true",
        GROKBOT_EVENTS_URL: "https://bot.example/",
        GROKBOT_WEBHOOK_SECRET: "sek",
      },
      fetch,
      log() {},
    },
  );
  assert.equal(seen.headers["X-Event-Signature"], grokbotSignature(seen.body, "sek"));
  assert.equal(seen.body.includes("$"), false);
});

await test("lead tags map to the highest-intent event", () => {
  assert.equal(eventForLeadTags(["Seller Lead", "Homeowner Dashboard", "List With Us"]), "list_with_us");
  assert.equal(eventForLeadTags(["Cash Offer", "List With Us"]), "list_with_us");
  assert.equal(eventForLeadTags(["Seller Lead", "Homeowner Dashboard", "Cash Offer"]), "cash_offer_dashboard");
  assert.equal(eventForLeadTags(["Seller Lead", "Homeowner Dashboard", "Requested CMA"]), "requested_cma");
  assert.equal(eventForLeadTags(["Seller Lead", "Homeowner Dashboard", "Equity Calculator"]), "equity_calculator");
  assert.equal(eventForLeadTags(["Homeowner Dashboard", "Update Home Facts"]), "update_home_details");
  assert.equal(eventForLeadTags(["Buyer Lead", "Homeowner Dashboard"]), null);
  assert.equal(eventForLeadTags(["Homeowner Dashboard", "Financing"]), null);
});

await test("repeat texts are only for a repeat viewer or a hot score", () => {
  assert.equal(shouldNotifyHomeValueRepeat({ repeatDays: 1, score: 10, hotAt: 60 }), false);
  assert.equal(shouldNotifyHomeValueRepeat({ repeatDays: 3, score: 10, hotAt: 60 }), true);
  assert.equal(shouldNotifyHomeValueRepeat({ repeatDays: 1, score: 60, hotAt: 60 }), true);
});

await test("each call site posts its own event and skips opens", () => {
  const lead = readFileSync(new URL("../../src/app/api/lead/route.ts", import.meta.url), "utf8");
  const ingest = readFileSync(new URL("../../src/app/api/homeowners/ingest/route.ts", import.meta.url), "utf8");
  const cash = readFileSync(new URL("../../src/app/api/homeowners/cash-offer/route.ts", import.meta.url), "utf8");
  const view = readFileSync(new URL("../../src/lib/homeowners/dashboardView.ts", import.meta.url), "utf8");
  const viewRoute = readFileSync(new URL("../../src/app/api/dashboard/view/route.ts", import.meta.url), "utf8");
  assert.match(lead, /eventForLeadTags\(tags\)/);
  assert.match(lead, /notifyGrokbot\(/);
  assert.match(ingest, /event: "home_value_signup"/);
  assert.match(cash, /event: "cash_offer_form"/);
  assert.match(viewRoute, /handleDashboardView/);
  assert.match(view, /event: "home_value_repeat"/);
  assert.match(view, /shouldNotifyHomeValueRepeat/);
  assert.doesNotMatch(view, /email-opened|email\.opened/);
});

console.log(`\n${passed} passed`);
