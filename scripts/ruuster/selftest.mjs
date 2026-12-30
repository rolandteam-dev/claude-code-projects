#!/usr/bin/env node
/**
 * Ruuster / shared engine policy. No network, no Follow Up Boss, no email send.
 *
 *   npm run ruuster:test
 */
import assert from "node:assert/strict";
import { site } from "../../src/lib/site.ts";
import { pacificParts } from "../../src/lib/homeowners/sellerBacklog.ts";
import { sellerTag, suppressTags } from "../../src/lib/homeowners/sellerAuto.ts";
import { readPostalAddress } from "../../src/lib/engine/postal.ts";
import {
  SuppressionList,
  fubSuppressTags,
  loadCombinedExclusions,
  loadExclusions,
  parseExclusionText,
} from "../../src/lib/engine/suppression.ts";
import {
  DEFAULT_EXCLUDED_STAGES,
  evaluateBuyer,
  excludedStages,
  sellerTagName,
} from "../../src/lib/engine/eligibility.ts";
import {
  buyerPeopleListPath,
  nextBuyerPeoplePath,
  personFromFub as ruusterPersonFromFub,
  readBuyerPeople,
  scanBuyerPeople,
} from "../../src/lib/ruuster/fub.ts";
import {
  importExclusionEmails,
  parseExclusionImport,
} from "../../src/lib/ruuster/exclusions.ts";
import { memoryRuusterStore, resetMemoryRuusterStore } from "../../src/lib/ruuster/store.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runImport } from "./import-exclusions.mjs";
import {
  DEFAULT_WARMUP_DAILY_CAPS,
  deliverabilityPauseReason,
  evaluateSendGate,
  warmupDailyCap,
  weeklyContactCap,
  withinWeeklyContactCap,
} from "../../src/lib/engine/policy.ts";
import { engineFubWritesEnabled, fubExchange } from "../../src/lib/engine/fubExchange.ts";
import { createFubReadClient, resolveReadUrl } from "../../src/lib/engine/fubRead.ts";
import { personFromFub, summarizeBuyerCensus } from "../../src/lib/engine/census.ts";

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

function jsonResponse(status, body, headers = {}) {
  const text = body === undefined ? "" : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headers[name.toLowerCase()] ?? null },
    text: async () => text,
  };
}

const emptySuppression = { reason: () => null };
const oneExcluded = new Set(["already-on-ylopo@example.com"]);

test("postal address has no street fallback", () => {
  assert.equal(readPostalAddress({}), "");
  assert.equal(readPostalAddress({ HOMEOWNER_POSTAL_ADDRESS: "   ", POSTAL_ADDRESS: "  " }), "");
  assert.equal(readPostalAddress({ POSTAL_ADDRESS: "PO Box 1, Las Vegas, NV 89101" }), "PO Box 1, Las Vegas, NV 89101");
  assert.equal(
    readPostalAddress({
      POSTAL_ADDRESS: "shared",
      HOMEOWNER_POSTAL_ADDRESS: "homeowner box",
    }),
    "homeowner box",
  );
  assert.ok(!readPostalAddress({}).includes(site.address.streetAddress));
});

test("seller tag and suppression tags stay shared with the homeowner path", () => {
  const savedSeller = process.env.SELLER_AUTO_TAG;
  const savedSuppress = process.env.FUB_SUPPRESS_TAGS;
  delete process.env.SELLER_AUTO_TAG;
  delete process.env.FUB_SUPPRESS_TAGS;
  try {
    assert.equal(sellerTagName(), sellerTag());
    assert.deepEqual(fubSuppressTags(), suppressTags());
    assert.deepEqual(fubSuppressTags(), ["Bounced", "Unsubscribed", "Complained", "Do Not Email"]);
  } finally {
    if (savedSeller === undefined) delete process.env.SELLER_AUTO_TAG;
    else process.env.SELLER_AUTO_TAG = savedSeller;
    if (savedSuppress === undefined) delete process.env.FUB_SUPPRESS_TAGS;
    else process.env.FUB_SUPPRESS_TAGS = savedSuppress;
  }
});

test("suppression keeps the strongest reason and exclusions parse without logging", () => {
  const list = new SuppressionList();
  list.add("Person@Example.com", "unsubscribe");
  list.add("person@example.com", "bounce");
  list.add("person@example.com", "complaint");
  assert.equal(list.reason("PERSON@example.com"), "complaint");
  const parsed = parseExclusionText("already-on-ylopo@example.com\n# comment\nnot-an-email\n");
  assert.deepEqual([...parsed], ["already-on-ylopo@example.com"]);
  const missing = loadExclusions({
    env: { RUUSTER_EXCLUSION_FILE: "/tmp/does-not-exist-ruuster-exclusions" },
    readFile: () => {
      throw new Error("missing");
    },
  });
  assert.equal(missing.configured, false);
  assert.equal(missing.error, "exclusion file could not be read");
  const unset = loadExclusions({ env: {} });
  assert.equal(unset.configured, false);
  const loaded = loadExclusions({
    env: { RUUSTER_EXCLUSION_EMAILS: "Already-On-Ylopo@example.com" },
    readFile: () => {
      throw new Error("should not read");
    },
  });
  assert.equal(loaded.populated, true);
  assert.ok(loaded.emails.has("already-on-ylopo@example.com"));
});

test("eligibility drops sellers, bad mail, suppression, AgentLoft, and the exclusion list", () => {
  const rule = { mode: "tags", tags: ["Buyer", "Buyer Lead"] };
  const base = { rule, sellerTag: "Seller", suppression: emptySuppression, excluded: oneExcluded };
  assert.equal(evaluateBuyer({ email: "a@example.com", tags: ["Buyer"] }, base).eligible, true);
  assert.equal(evaluateBuyer({ email: "a@example.com", tags: ["Vendor"] }, base).reason, "not-buyer");
  assert.equal(evaluateBuyer({ email: "a@example.com", tags: ["Buyer", "Seller"] }, base).reason, "seller");
  assert.equal(evaluateBuyer({ email: "info@example.com", tags: ["Buyer"] }, base).reason, "invalid-email");
  const suppressed = new SuppressionList();
  suppressed.add("a@example.com", "bounce");
  assert.equal(
    evaluateBuyer({ email: "a@example.com", tags: ["Buyer"] }, { ...base, suppression: suppressed }).reason,
    "bounce",
  );
  assert.equal(
    evaluateBuyer({ email: "a@example.com", tags: ["Buyer", "Unsubscribed"] }, base).reason,
    "unsubscribe",
  );
  assert.equal(
    evaluateBuyer({ email: "a@example.com", tags: ["Buyer Lead", "AgentLoft Alerts"] }, base).reason,
    "agentloft-alerts",
  );
  assert.equal(
    evaluateBuyer({ email: "already-on-ylopo@example.com", tags: ["Buyer"] }, base).reason,
    "excluded",
  );
  assert.equal(
    evaluateBuyer({ email: "a@example.com", tags: ["Buyer"] }, { ...base, exclusionsUnavailable: true }).reason,
    "exclusions-unavailable",
  );
});

test("eligibility drops the default active, closed, and non-buyer stages", () => {
  const rule = { mode: "tags", tags: ["Buyer", "Buyer Lead"] };
  const base = { rule, sellerTag: "Seller", suppression: emptySuppression, excluded: oneExcluded };
  assert.deepEqual(DEFAULT_EXCLUDED_STAGES, [
    "Closed",
    "Under Contract",
    "Submitting Offers",
    "Showing Homes",
    "Appointment Set",
    "Met with Customer",
    "Sphere",
    "Recruiting",
    "Referred Out",
    "Vendor",
    "Listing Agreement",
  ]);
  assert.deepEqual(excludedStages({}), DEFAULT_EXCLUDED_STAGES);
  assert.equal(evaluateBuyer({ email: "a@example.com", tags: ["Buyer"], stage: "Lead" }, base).eligible, true);
  assert.equal(evaluateBuyer({ email: "a@example.com", tags: ["Buyer"], stage: "Spoke" }, base).eligible, true);
  assert.equal(evaluateBuyer({ email: "a@example.com", tags: ["Buyer"] }, base).eligible, true);
  for (const stage of DEFAULT_EXCLUDED_STAGES) {
    assert.equal(
      evaluateBuyer({ email: "a@example.com", tags: ["Buyer"], stage }, base).reason,
      "excluded-stage",
      stage,
    );
  }
  assert.equal(
    evaluateBuyer({ email: "a@example.com", tags: ["Buyer"], stage: "  closed  " }, base).reason,
    "excluded-stage",
  );
  assert.equal(
    evaluateBuyer({ email: "a@example.com", tags: ["Buyer"], stage: "UNDER CONTRACT" }, base).reason,
    "excluded-stage",
  );
  const override = { ...base, env: { RUUSTER_EXCLUDED_STAGES: "Trash, Lead" } };
  assert.deepEqual(excludedStages(override.env), ["Trash", "Lead"]);
  assert.equal(
    evaluateBuyer({ email: "a@example.com", tags: ["Buyer"], stage: "Closed" }, override).eligible,
    true,
  );
  assert.equal(
    evaluateBuyer({ email: "a@example.com", tags: ["Buyer"], stage: "lead" }, override).reason,
    "excluded-stage",
  );
  assert.deepEqual(excludedStages({ RUUSTER_EXCLUDED_STAGES: "   " }), DEFAULT_EXCLUDED_STAGES);
});

test("AgentLoft and AgentLoft Alerts tags are both excluded, and the tag list is overridable", () => {
  const rule = { mode: "tags", tags: ["Buyer", "Buyer Lead"] };
  const base = { rule, sellerTag: "Seller", suppression: emptySuppression, excluded: oneExcluded };
  assert.equal(
    evaluateBuyer({ email: "a@example.com", tags: ["Buyer Lead", "AgentLoft Alerts"] }, base).reason,
    "agentloft-alerts",
  );
  assert.equal(
    evaluateBuyer({ email: "a@example.com", tags: ["Buyer", "AgentLoft"] }, base).reason,
    "agentloft-alerts",
  );
  assert.equal(
    evaluateBuyer({ email: "a@example.com", tags: ["Buyer", "agentloft"] }, base).reason,
    "agentloft-alerts",
  );
  const override = { ...base, env: { RUUSTER_EXCLUSION_TAGS: "Ylopo Alerts" } };
  assert.equal(
    evaluateBuyer({ email: "a@example.com", tags: ["Buyer", "AgentLoft"] }, override).eligible,
    true,
  );
  assert.equal(
    evaluateBuyer({ email: "a@example.com", tags: ["Buyer", "Ylopo Alerts"] }, override).reason,
    "agentloft-alerts",
  );
});

test("combined exclusions union env, file, and store emails and fail closed when empty", async () => {
  resetMemoryRuusterStore();
  await memoryRuusterStore.upsertExclusions(["Store-Only@example.com", "already-on-ylopo@example.com"], "import");
  const combined = await loadCombinedExclusions({
    env: { RUUSTER_EXCLUSION_EMAILS: "Already-On-Ylopo@example.com, env-only@example.com" },
    listStoreEmails: () => memoryRuusterStore.listExclusionEmails(),
  });
  assert.equal(combined.configured, true);
  assert.equal(combined.populated, true);
  assert.equal(combined.error, null);
  assert.ok(combined.emails.has("already-on-ylopo@example.com"));
  assert.ok(combined.emails.has("env-only@example.com"));
  assert.ok(combined.emails.has("store-only@example.com"));
  assert.equal(combined.emails.size, 3);

  const storeOnly = await loadCombinedExclusions({
    env: {},
    listStoreEmails: async () => ["pg@example.com"],
  });
  assert.equal(storeOnly.configured, true);
  assert.equal(storeOnly.populated, true);
  assert.ok(storeOnly.emails.has("pg@example.com"));

  const empty = await loadCombinedExclusions({
    env: {},
    listStoreEmails: async () => [],
  });
  assert.equal(empty.configured, true);
  assert.equal(empty.populated, false);

  const unset = await loadCombinedExclusions({ env: {} });
  assert.equal(unset.configured, false);
  assert.equal(unset.populated, false);

  const storeFailed = await loadCombinedExclusions({
    env: { RUUSTER_EXCLUSION_EMAILS: "keep@example.com" },
    listStoreEmails: async () => {
      throw new Error("db down");
    },
  });
  assert.equal(storeFailed.configured, false);
  assert.equal(storeFailed.populated, false);
  assert.equal(storeFailed.error, "exclusion store could not be read");
  resetMemoryRuusterStore();
});

test("exclusion import is idempotent and reports counts only", async () => {
  resetMemoryRuusterStore();
  const parsed = parseExclusionImport(
    "Keep-Me@example.com\n# comment\nnot-an-email\nkeep-me@example.com\nalso@example.com\n",
  );
  assert.equal(parsed.parsed, 2);
  assert.equal(parsed.skipped, 2);
  const first = await importExclusionEmails(parsed.emails, {
    store: memoryRuusterStore,
    source: "import",
  });
  assert.equal(first.inserted, 2);
  assert.equal(first.alreadyPresent, 0);
  assert.equal(first.total, 2);
  const second = await importExclusionEmails(parsed.emails, {
    store: memoryRuusterStore,
    source: "import",
  });
  assert.equal(second.inserted, 0);
  assert.equal(second.alreadyPresent, 2);
  assert.equal(second.total, 2);
  const listed = await memoryRuusterStore.listExclusionEmails();
  assert.deepEqual(listed.sort(), ["also@example.com", "keep-me@example.com"]);
  const printed = JSON.stringify({ parsed, first, second });
  assert.ok(!printed.includes("Keep-Me@example.com"));
  resetMemoryRuusterStore();
});

test("the exclusion import command prints counts only and stays dry without a database", async () => {
  const src = await import("node:fs").then((fs) => fs.readFileSync(new URL("./import-exclusions.mjs", import.meta.url), "utf8"));
  assert.doesNotMatch(src, /console\.log\([^)]*email/i);
  const dir = mkdtempSync(join(tmpdir(), "ruuster-excl-"));
  const file = join(dir, "emails.txt");
  const secret = "hidden-exclusion@example.com";
  writeFileSync(file, `${secret}\n# skip\nnot-an-email\n`);
  const lines = [];
  try {
    const dry = await runImport(["node", "import-exclusions.mjs", file, "--dry-run"], {}, {
      log: (line) => lines.push(line),
      error: (line) => lines.push(line),
    });
    assert.equal(dry, 0);
    const dryPrinted = lines.join("\n");
    const dryReport = JSON.parse(dryPrinted);
    assert.equal(dryReport.parsed, 1);
    assert.equal(dryReport.skipped, 2);
    assert.ok(!dryPrinted.includes(secret));

    lines.length = 0;
    const blocked = await runImport(["node", "import-exclusions.mjs", file], {}, {
      log: (line) => lines.push(line),
      error: (line) => lines.push(line),
    });
    assert.equal(blocked, 2);
    assert.match(lines.join("\n"), /DATABASE_URL/);
    assert.ok(!lines.join("\n").includes(secret));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the send reader keeps Follow Up Boss stage on each person", () => {
  const person = ruusterPersonFromFub({
    id: 9,
    emails: [{ value: "buyer@example.com" }],
    tags: ["Buyer"],
    stage: "Closed",
  });
  assert.equal(person?.stage, "Closed");
  const nested = ruusterPersonFromFub({
    id: 10,
    emails: [{ value: "buyer2@example.com" }],
    tags: ["Buyer"],
    stage: { name: "Showing Homes" },
  });
  assert.equal(nested?.stage, "Showing Homes");
});

test("the send gate stays shut unless the flag, address, list, and pause all allow it", () => {
  const stats = { sent: 0, bounces: 0, complaints: 0 };
  assert.equal(evaluateSendGate({ env: {}, stats, exclusionsPopulated: true }).code, "flag-off");
  assert.equal(
    evaluateSendGate({ env: { RUUSTER_SEND_ENABLED: "TRUE" }, stats, exclusionsPopulated: true }).code,
    "flag-off",
  );
  const ready = { RUUSTER_SEND_ENABLED: "true", POSTAL_ADDRESS: "PO Box 1, Las Vegas, NV 89101" };
  assert.equal(evaluateSendGate({ env: ready, stats, exclusionsPopulated: false }).code, "exclusions-not-configured");
  assert.equal(
    evaluateSendGate({ env: { RUUSTER_SEND_ENABLED: "true" }, stats, exclusionsPopulated: true }).code,
    "no-postal-address",
  );
  assert.equal(
    evaluateSendGate({ env: { ...ready, RUUSTER_SEND_PAUSED: "true" }, stats, exclusionsPopulated: true }).code,
    "manual-pause",
  );
  assert.equal(evaluateSendGate({ env: ready, stats, exclusionsPopulated: true }).ok, true);
  const paused = evaluateSendGate({
    env: ready,
    stats: { sent: 50, bounces: 1, complaints: 0 },
    exclusionsPopulated: true,
  });
  assert.equal(paused.code, "deliverability-pause");
  const dailyComplaints = evaluateSendGate({
    env: ready,
    stats: { sent: 20, bounces: 0, complaints: 2, complaintsToday: 2 },
    exclusionsPopulated: true,
  });
  assert.equal(dailyComplaints.code, "deliverability-pause");
});

test("warm-up is five weeks, parked until a start date, then steady", () => {
  assert.deepEqual([...DEFAULT_WARMUP_DAILY_CAPS], [50, 100, 250, 500, 1000]);
  const now = new Date("2026-07-15T17:00:00Z");
  const today = pacificParts(now).day;
  const parked = warmupDailyCap(now, {});
  assert.equal(parked.phase, "parked");
  assert.equal(parked.cap, 50);

  const week0 = warmupDailyCap(now, { RUUSTER_WARMUP_START_DATE: today });
  assert.equal(week0.week, 0);
  assert.equal(week0.cap, 50);
  assert.equal(week0.phase, "warmup");

  const [y, m, d] = today.split("-").map(Number);
  const start = new Date(Date.UTC(y, m - 1, d - 14)).toISOString().slice(0, 10);
  const week2 = warmupDailyCap(now, { RUUSTER_WARMUP_START_DATE: start });
  assert.equal(week2.week, 2);
  assert.equal(week2.cap, 250);

  const steady = warmupDailyCap(now, { RUUSTER_WARMUP_START_DATE: "2020-01-01" });
  assert.equal(steady.phase, "steady");
  assert.equal(steady.cap, 1000);

  const junk = warmupDailyCap(now, { RUUSTER_WARMUP_CAPS: "1,2,3", RUUSTER_WARMUP_START_DATE: today });
  assert.equal(junk.cap, 50);
});

test("pause at 2% bounces, early complaint counts, or a trailing 7-day complaint rate", () => {
  assert.equal(deliverabilityPauseReason({ sent: 49, bounces: 49, complaints: 0 }), null);
  assert.match(deliverabilityPauseReason({ sent: 50, bounces: 1, complaints: 0 }), /bounce/);
  assert.equal(deliverabilityPauseReason({ sent: 51, bounces: 1, complaints: 0 }), null);

  assert.equal(deliverabilityPauseReason({ sent: 100, bounces: 0, complaints: 2, complaintsToday: 1 }), null);
  assert.match(deliverabilityPauseReason({ sent: 100, bounces: 0, complaints: 3, complaintsToday: 1 }), /complaints reached 3/);
  assert.match(deliverabilityPauseReason({ sent: 40, bounces: 0, complaints: 2, complaintsToday: 2 }), /one day/);
  assert.equal(deliverabilityPauseReason({ sent: 1000, bounces: 0, complaints: 2, complaintsToday: 1 }), null);

  const onTheLine = deliverabilityPauseReason({
    sent: 5000,
    bounces: 0,
    complaints: 10,
    complaintsToday: 2,
    trailingSends: 10000,
    trailingComplaints: 10,
  });
  assert.equal(onTheLine, null);
  assert.match(
    deliverabilityPauseReason({
      sent: 5000,
      bounces: 0,
      complaints: 11,
      trailingSends: 10000,
      trailingComplaints: 11,
    }),
    /exceeded/,
  );
  assert.equal(
    deliverabilityPauseReason({
      sent: 1001,
      bounces: 0,
      complaints: 1,
      trailingSends: 1001,
      trailingComplaints: 1,
    }),
    null,
  );
  assert.equal(weeklyContactCap({}), 1);
  const now = new Date("2026-07-15T00:00:00Z");
  assert.equal(withinWeeklyContactCap([], now, 1), true);
  assert.equal(withinWeeklyContactCap([now], now, 1), false);
  assert.equal(withinWeeklyContactCap([new Date(now.getTime() - 8 * 86_400_000)], now, 1), true);
  assert.equal(withinWeeklyContactCap([new Date(now.getTime() - 6 * 86_400_000)], now, 1), false);
  assert.equal(withinWeeklyContactCap([], now, 0), false);
});

test("Follow Up Boss writes stay off, and 429 backs off", async () => {
  assert.equal(engineFubWritesEnabled({}), false);
  let writes = 0;
  const blocked = await fubExchange({
    method: "POST",
    url: "https://evil.example/v1/events",
    apiKey: "test-key",
    body: { email: "hidden@example.com" },
    env: {},
    fetchImpl: async () => {
      writes += 1;
      return jsonResponse(200, {});
    },
  });
  assert.equal(blocked.reason, "writes-disabled");
  assert.equal(writes, 0);

  const refused = await fubExchange({
    method: "POST",
    url: "https://evil.example/v1/events",
    apiKey: "test-key",
    env: { ENGINE_FUB_WRITES_ENABLED: "true" },
    fetchImpl: async () => {
      writes += 1;
      return jsonResponse(200, {});
    },
  });
  assert.equal(refused.reason, "refused-url");
  assert.equal(writes, 0);

  const calls = [];
  const sleeps = [];
  const result = await fubExchange({
    method: "GET",
    url: "https://api.followupboss.com/v1/people?limit=1",
    apiKey: "test-key",
    fetchImpl: async (_url, init) => {
      calls.push(init.method);
      if (calls.length === 1) return jsonResponse(429, { error: "slow" }, { "retry-after": "2" });
      return jsonResponse(200, { people: [] });
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(calls, ["GET", "GET"]);
  assert.deepEqual(sleeps, [2000]);

  let postCalls = 0;
  const post = await fubExchange({
    method: "POST",
    url: "https://api.followupboss.com/v1/notes",
    apiKey: "test-key",
    body: { body: "note" },
    env: { ENGINE_FUB_WRITES_ENABLED: "true" },
    fetchImpl: async () => {
      postCalls += 1;
      return jsonResponse(500, { error: "nope" });
    },
    sleep: async () => {
      throw new Error("a failed write must not be retried");
    },
  });
  assert.equal(post.reason, "fub_500");
  assert.equal(postCalls, 1);
});

test("the read client can only GET, and only on the Follow Up Boss host", async () => {
  assert.throws(() => resolveReadUrl("https://api.followupboss.com", "https://evil.example/v1/people"));
  const methods = [];
  const client = createFubReadClient({
    apiKey: "test-key",
    fetchImpl: async (_url, init) => {
      methods.push(init.method);
      assert.equal(init.body, undefined);
      return jsonResponse(200, { people: [{ id: 1 }] });
    },
  });
  assert.deepEqual(Object.keys(client), ["getJson"]);
  assert.equal("post" in client, false);
  const got = await client.getJson("/v1/people?limit=1");
  assert.equal(got.ok, true);
  assert.deepEqual(methods, ["GET"]);
});

test("the census prints counts only", () => {
  const secret = "hidden-person@example.com";
  const raw = {
    name: "Hidden Person",
    phone: "702-555-0100",
    address: "line-1",
    emails: [{ value: secret }],
    tags: ["Buyer"],
    stage: "Lead",
    source: "YouTube",
  };
  const person = personFromFub(raw);
  assert.deepEqual(Object.keys(person).sort(), ["email", "source", "stage", "tags"]);
  const other = personFromFub({
    emails: [{ value: "already-on-ylopo@example.com" }],
    tags: ["Buyer"],
    stage: { name: "Spoke" },
    source: "Ylopo",
  });
  const seller = personFromFub({
    emails: [{ value: "seller@example.com" }],
    tags: ["Seller"],
    stage: "Lead",
    source: "Website",
  });
  const report = summarizeBuyerCensus([person, other, seller], {
    suppression: emptySuppression,
    excluded: oneExcluded,
    rule: { mode: "tags", tags: ["Buyer"] },
    sellerTag: "Seller",
  });
  assert.equal(report.scanned, 3);
  assert.equal(report.buyers, 2);
  assert.equal(report.eligible, 1);
  assert.equal(report.ineligible.excluded, 1);
  assert.equal(report.ineligible.seller, 1);
  assert.deepEqual(report.byStage, { Lead: 1 });

  const closed = personFromFub({
    emails: [{ value: "closed-buyer@example.com" }],
    tags: ["Buyer"],
    stage: "Closed",
    source: "YouTube",
  });
  const tagged = personFromFub({
    emails: [{ value: "agentloft-buyer@example.com" }],
    tags: ["Buyer", "AgentLoft"],
    stage: "Lead",
    source: "Website",
  });
  const staged = summarizeBuyerCensus([person, closed, tagged], {
    suppression: emptySuppression,
    excluded: oneExcluded,
    rule: { mode: "tags", tags: ["Buyer"] },
    sellerTag: "Seller",
  });
  assert.equal(staged.eligible, 1);
  assert.equal(staged.ineligible["excluded-stage"], 1);
  assert.equal(staged.ineligible["agentloft-alerts"], 1);
  assert.deepEqual(staged.byStage, { Lead: 1 });
  assert.deepEqual(report.bySource, { YouTube: 1 });
  const printed = JSON.stringify(report);
  assert.ok(!printed.includes(secret));
  assert.ok(!printed.includes("Hidden Person"));
  assert.ok(!printed.includes("702-555-0100"));
  assert.ok(!printed.includes("line-1"));
  assert.ok(!printed.includes("already-on-ylopo@example.com"));
});

test("the daily send follows the Follow Up Boss nextLink cursor and keeps page size", async () => {
  const path = buyerPeopleListPath({});
  assert.match(path, /tags=Buyer/);
  assert.match(path, /Buyer(\+|%20)Lead/);
  assert.match(path, /limit=100/);

  const cursor = "eyJzaW5jZUlkIjoxMDV9";
  const nextLink =
    "https://api.followupboss.com/v1/people?limit=100&fields=id,firstName,lastName,emails,tags,stage,assignedUserId,assignedPondId,price,addresses,customFields&tags=Buyer,Buyer+Lead&next=" +
    cursor;
  assert.equal(
    nextBuyerPeoplePath(path, { next: cursor, nextLink }),
    nextLink,
  );
  const cursorOnly = nextBuyerPeoplePath(path, { next: cursor });
  assert.match(cursorOnly, /limit=100/);
  assert.match(cursorOnly, /next=eyJzaW5jZUlkIjoxMDV9/);
  assert.match(cursorOnly, /tags=Buyer/);

  const seen = [];
  const client = {
    async getJson(requestPath) {
      seen.push(requestPath);
      if (requestPath === cursor || requestPath === `/${cursor}`) {
        return { ok: false, status: 404, reason: "fub_404" };
      }
      if (seen.length === 1) {
        return {
          ok: true,
          status: 200,
          body: {
            people: [{ id: 1, firstName: "Alex", emails: [{ value: "alex@example.com" }], tags: ["Buyer"], stage: "Lead" }],
            _metadata: { next: cursor, nextLink },
          },
        };
      }
      assert.equal(requestPath, nextLink);
      return {
        ok: true,
        status: 200,
        body: {
          people: [{ id: 2, firstName: "Sam", emails: [{ value: "sam@example.com" }], tags: ["Buyer Lead"], stage: "Lead" }],
          _metadata: { next: null, nextLink: null },
        },
      };
    },
  };
  const people = await readBuyerPeople(client, { env: {} });
  assert.equal(seen.length, 2);
  assert.equal(people.length, 2);
  assert.equal(seen[1], nextLink);
  assert.doesNotMatch(seen.join("\n"), new RegExp(`^${cursor}$`, "m"));

  const many = [];
  const paging = {
    async getJson(requestPath) {
      many.push(requestPath);
      const page = many.length;
      const more = page < 51;
      const token = `cursor-${page}`;
      return {
        ok: true,
        status: 200,
        body: {
          people: [{ id: page, emails: [{ value: `p${page}@example.com` }], tags: ["Buyer"], stage: "Lead" }],
          _metadata: more
            ? {
                next: token,
                nextLink: `https://api.followupboss.com/v1/people?limit=100&tags=Buyer,Buyer+Lead&next=${token}`,
              }
            : {},
        },
      };
    },
  };
  const scanned = await readBuyerPeople(paging, { env: {} });
  assert.equal(many.length, 51);
  assert.equal(scanned.length, 51);
  assert.match(many[1], /next=cursor-1/);
  assert.match(many[1], /limit=100/);
});

test("a failed Follow Up Boss page is reported instead of treated as a finished scan", async () => {
  let calls = 0;
  const client = {
    async getJson() {
      calls += 1;
      if (calls === 1) {
        return {
          ok: true,
          status: 200,
          body: {
            people: [{ id: 1, emails: [{ value: "one@example.com" }], tags: ["Buyer"], stage: "Lead" }],
            _metadata: {
              next: "cursor-2",
              nextLink: "https://api.followupboss.com/v1/people?limit=100&next=cursor-2",
            },
          },
        };
      }
      return { ok: false, status: 404, reason: "fub_404" };
    },
  };
  const scan = await scanBuyerPeople(client, { env: {} });
  assert.equal(scan.complete, false);
  assert.equal(scan.error, "fub_404");
  assert.equal(scan.pages, 1);
  assert.equal(scan.people.length, 1);
});

await run();
