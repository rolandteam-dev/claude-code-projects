#!/usr/bin/env node
/**
 * Self-test for the Battr audit. No Follow Up Boss key required.
 *
 *   node scripts/battr/selftest.mjs
 *
 * Two layers:
 *   1. Unit — fixtures through the pure classifier, asserting each rule.
 *   2. End-to-end — a local fixture server standing in for the FUB API, with
 *      the real engine run against it as a subprocess, asserting the report and
 *      that a dry run issues no writes.
 */
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";

import { classify, buildTouchIndex, classifyForList, runCombinedList, isExemptAgent, readInboundEmails, findUnansweredInbound, runReportOnlyLists, foldTouches, DAY_MS } from "./classify.mjs";
import { evaluateCondition, evaluateSet } from "./filters.mjs";
import { normalizeContact, warningIsCurrent } from "./contact.mjs";
import { isDayAllowed } from "./schedule.mjs";
import { planCaps, renderCapList, isSoiAgent, prioritizeSoiSweepsOn, fillSweepBatch, sweepSlotDecision } from "./caps.mjs";
import { overdueDays, renderParitySections } from "./parity.mjs";
import { isDncSweepExempt, hasDncTag, dncSweepPondName, daysSinceWarned, graceDaysFor, warningGraceHold, addCalendarDays, nextAllowedSweepDay, earliestSweepDate } from "./sweep-gates.mjs";
import { confirmUnansweredInbound } from "./unanswered.mjs";
import { emailOrigin, foldEmailTouches, isGrokbotAutomatedText } from "./communication.mjs";
import { lists, listById, memberListsOf, reportOnlyLists, TIMEFRAMES, TIMEFRAME_IDS, PROFILE_MEMBER_IDS, BLANK_TIMEFRAME_LIST_IDS, isBlankTimeframeOnlyRecord } from "./lists.mjs";
import { detectAtBats, summarizeAgents, formatRate } from "./atbats.mjs";
import { buildAgentDigests, deliverDigests, renderDigestText, renderDigestHtml, digestSubject, pondSentence } from "./alerts.mjs";
import { describeError, fromAddress, mailConfigured, sendMail } from "./email.mjs";
import { parseCsv, findColumn, mapRows } from "./import-atbats.mjs";
import { bucketForSource, bucketName, isSourceAudited, leadBuckets, unmappedPolicy } from "./sources.mjs";
import { pondForLead, pondForSweep, matchPond, ageInDays } from "./ponds.mjs";
import { FubClient } from "./fub.mjs";
import { appendComparisons, readComparisons, drift } from "./compare.mjs";
import { rules } from "./rules.mjs";
import { indexCommitments, commitmentHold, taskDueDay, isTaskCompleted, appointmentHolds, appointmentPersonIds, loadCommitments } from "./commitments.mjs";
import { classifyLiveStages, liveStageLists, liveStageActionsOn, extraMemberIds, planLiveNudges, escalates, buildEscalationDigest, renderEscalationText, renderEscalationHtml, escalationSubject } from "./live-stages.mjs";
import { classifySoiCompanyLeads, soiNoTimeframeList, soiLiveList, renderSoiSweepSection, soiCleanupOn, SOI_NO_TIMEFRAME_LIST_ID, SOI_LIVE_LIST_ID } from "./soi-rules.mjs";
import { combinedWithMembers } from "./lists.mjs";
import { OURS_SEP_25, SEP_25, TIMELINE, SEP_8, SEP_10, SEP_11, SEP_12, SEP_13, SEP_15, SEP_16, SEP_17, SEP_18, SEP_20, SEP_22, SEP_24, FUB_FIELDS, SOURCE_COUNTS, observedLists } from "./observed.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");

/** Where the end-to-end run writes. Never the repository's own battr-logs. */
const SCRATCH_LOGS = join(tmpdir(), `battr-selftest-${process.pid}`);

const NOW = Date.UTC(2026, 8, 1, 12, 0, 0); // 2026-09-01, fixed so tests don't drift
const daysAgo = (n) => new Date(NOW - n * DAY_MS).toISOString();

let passed = 0;
const check = (label, fn) => {
  const ok = () => {
    passed++;
    console.log(`  ✓ ${label}`);
  };
  const fail = (err) => {
    console.error(`  ✗ ${label}\n    ${err.message}`);
    process.exitCode = 1;
  };
  try {
    const out = fn();
    // Some checks are async; a rejected promise must fail the run, not vanish.
    if (out && typeof out.then === "function") return out.then(ok, fail);
    ok();
  } catch (err) {
    fail(err);
  }
  return undefined;
};

// --------------------------------------------------------------- unit fixtures

const lead = (over = {}) => ({
  id: 1,
  name: "Test Lead",
  created: daysAgo(60),
  assignedUserId: 10,
  assignedTo: "Jason Shawver",
  stage: "Nurture",
  source: "Zillow Preferred",
  tags: [],
  ...over,
});

const touched = (id, daysSince, { inboundDaysSince } = {}) =>
  buildTouchIndex({
    calls: [{ personId: id, created: daysAgo(daysSince), isIncoming: false }],
    texts: inboundDaysSince ? [{ personId: id, created: daysAgo(inboundDaysSince), isIncoming: true }] : [],
    emails: [],
  });

console.log("\nUnit — classification rules");

check("recent touch is compliant", () => {
  const r = classify(lead(), touched(1, 2), rules, NOW);
  assert.equal(r.status, "compliant");
  assert.equal(r.daysSinceTouch, 2);
});

check(`${rules.atRiskDays}d without a touch is at risk`, () => {
  const r = classify(lead(), touched(1, rules.atRiskDays), rules, NOW);
  assert.equal(r.status, "at_risk");
});

check("one day short of the threshold is still compliant", () => {
  const r = classify(lead(), touched(1, rules.atRiskDays - 1), rules, NOW);
  assert.equal(r.status, "compliant");
});

check(`${rules.neglectedDays}d without a touch is neglected`, () => {
  const r = classify(lead(), touched(1, rules.neglectedDays), rules, NOW);
  assert.equal(r.status, "neglected");
});

check("a never-touched lead runs its clock from creation", () => {
  const r = classify(lead({ created: daysAgo(30) }), new Map(), rules, NOW);
  assert.equal(r.status, "neglected");
  assert.equal(r.neverTouched, true);
  assert.equal(r.daysSinceTouch, 30);
});

check("a brand-new lead is exempt", () => {
  const r = classify(lead({ created: daysAgo(1) }), new Map(), rules, NOW);
  assert.equal(r.status, "excluded");
  assert.match(r.reason, /too new/);
});

check("a protected stage is never swept", () => {
  const r = classify(lead({ stage: "Under Contract" }), touched(1, 90), rules, NOW);
  assert.equal(r.status, "excluded");
  assert.match(r.reason, /protected stage/);
});

check("a NOCONTACT lead is excluded", () => {
  const r = classify(lead({ tags: ["NOCONTACT"] }), touched(1, 90), rules, NOW);
  assert.equal(r.status, "excluded");
});

check("NOTEXT alone does NOT exempt — the phone still works", () => {
  const r = classify(lead({ tags: ["NOTEXT"] }), touched(1, 90), rules, NOW);
  assert.equal(r.status, "neglected");
});

check("a lead already in a pond is excluded", () => {
  const r = classify(lead({ assignedUserId: null, assignedPondId: 5 }), new Map(), rules, NOW);
  assert.equal(r.status, "excluded");
  assert.match(r.reason, /pond/);
});

check("an exempt agent's leads are excluded", () => {
  const r = classify(lead({ assignedTo: "Mike Roland" }), touched(1, 90), rules, NOW);
  assert.equal(r.status, "excluded");
  assert.match(r.reason, /exempt agent/);
});

check("unanswered inbound is flagged but does not escalate by default", () => {
  const r = classify(lead(), touched(1, 5, { inboundDaysSince: 1 }), rules, NOW);
  assert.equal(r.unanswered, true);
  assert.equal(r.status, "compliant", "escalateUnanswered is off by default — mirrors Battr");
});

check("escalateUnanswered halves the at-risk clock when enabled", () => {
  const escalating = { ...rules, escalateUnanswered: true };
  const r = classify(lead(), touched(1, 4, { inboundDaysSince: 1 }), escalating, NOW);
  assert.equal(r.status, "at_risk");
});

check("email never counts as working a lead", () => {
  // FUB makes mass email one click, so counting it would let a single blast
  // mark the whole database as worked. Calls and texts only.
  const emailed = normalizeContact(
    { id: 77, stage: "Lead", created: daysAgo(60), assignedUserId: 5, tags: [], lastCommunication: daysAgo(1) },
    { lastOutbound: 0, lastInbound: 0 }
  );
  assert.equal(
    emailed.custom_fields.fub.system_lastCommunication,
    null,
    "FUB's own lastCommunication counts email and inbound, so it is not a fallback"
  );

  const called = normalizeContact(
    { id: 78, stage: "Lead", created: daysAgo(60), assignedUserId: 5, tags: [] },
    { lastOutbound: new Date(daysAgo(2)).getTime(), lastInbound: 0 }
  );
  assert.ok(called.custom_fields.fub.system_lastCommunication, "a call or text does count");
});

check("an email-only lead reads as neglected — intended, not a bug", () => {
  const c = normalizeContact(
    { id: 79, stage: "Lead", created: daysAgo(60), assignedUserId: 5, assignedTo: "Some Agent", tags: [], lastCommunication: daysAgo(1) },
    { lastOutbound: 0, lastInbound: 0 }
  );
  // Warned already, so the interlock is satisfied and the tier is reachable.
  c.custom_fields.fub.customBattrAtRiskSince = daysAgo(3);
  assert.equal(classifyForList(c, listById(1104), NOW), "neglected");
});

check("a lead calling or texting us counts as a touch", () => {
  // Mike's rule for calls and texts. A live two-way conversation is not a neglected
  // lead, whichever side started it. An email reply does not get that spare at sweep time.
  const called = normalizeContact(
    { id: 90, stage: "Lead", created: daysAgo(60), assignedUserId: 5, assignedTo: "Some Agent", tags: [] },
    { lastOutbound: 0, lastInbound: new Date(daysAgo(1)).getTime() }
  );
  assert.equal(called.custom_fields.fub.system_lastCommunication, daysAgo(1));
  assert.equal(classifyForList(called, listById(1104), NOW), "compliant");
});

check("inbound can be switched back off without touching the engine", () => {
  const ignored = normalizeContact(
    { id: 91, stage: "Lead", created: daysAgo(60), assignedUserId: 5, tags: [] },
    { lastOutbound: 0, lastInbound: new Date(daysAgo(1)).getTime() },
    {},
    { inboundCountsAsTouch: false }
  );
  assert.equal(ignored.custom_fields.fub.system_lastCommunication, null);
});

check("the most recent contact wins, whichever direction it came from", () => {
  const c = normalizeContact(
    { id: 92, stage: "Lead", created: daysAgo(60), assignedUserId: 5, tags: [] },
    { lastOutbound: new Date(daysAgo(9)).getTime(), lastInbound: new Date(daysAgo(2)).getTime() }
  );
  assert.equal(c.custom_fields.fub.system_lastCommunication, daysAgo(2));
});

check("a lead who called in and was never called back is still findable", () => {
  // This is what inboundCountsAsTouch costs: the lead reads as compliant. It
  // must not therefore be invisible — the report's unanswered-inbound section
  // is keyed on exactly this shape, so assert the shape holds.
  const c = normalizeContact(
    { id: 93, stage: "Lead", created: daysAgo(60), assignedUserId: 5, tags: [] },
    { lastOutbound: new Date(daysAgo(20)).getTime(), lastInbound: new Date(daysAgo(5)).getTime() }
  );
  assert.equal(classifyForList(c, listById(1104), NOW), "compliant", "not swept — that is the point");
  assert.ok(
    c._touch.lastInbound > c._touch.lastOutbound,
    "and this is what puts it in 'Inbound, never answered'"
  );
  assert.ok(rules.unansweredInboundDays > 0, "the section has a threshold to fire on");
});

check("calls and texts fold into one touch index, in both directions", () => {
  const index = buildTouchIndex({
    calls: [{ personId: 1, created: daysAgo(30), isIncoming: false }],
    texts: [{ personId: 1, created: daysAgo(3), isIncoming: true }],
  });
  assert.equal(index.get(1).lastOutbound, new Date(daysAgo(30)).getTime());
  assert.equal(index.get(1).lastInbound, new Date(daysAgo(3)).getTime());
});

check("a reply from the lead is found, a blast to the lead is not", () => {
  // Classifies a row. The sweep does not call this: an email reply does not spare a lead.
  const { latest, undirected } = readInboundEmails([
    { created: daysAgo(9), isIncoming: false }, // the blast — ignored
    { created: daysAgo(3), isIncoming: true }, // the reply — this is what counts
    { created: daysAgo(1), isIncoming: false },
  ]);
  assert.equal(new Date(latest).toISOString(), daysAgo(3));
  assert.equal(undirected, 0);
});

check("outbound-only email earns no reprieve", () => {
  const { latest } = readInboundEmails([
    { created: daysAgo(1), isIncoming: false },
    { created: daysAgo(2), direction: "outbound" },
  ]);
  assert.equal(latest, 0, "a mass email is not an inbound reply");
});

check("an email with no direction is counted, never guessed", () => {
  // Guessing inbound reopens the mass-email hole; guessing outbound sweeps live
  // conversations. Neither — count it and put it in the report.
  const { latest, undirected } = readInboundEmails([{ created: daysAgo(1) }]);
  assert.equal(latest, 0);
  assert.equal(undirected, 1);
});

check("undated and malformed email rows are skipped, not thrown on", () => {
  // A row with no usable timestamp says nothing about when the lead replied, so
  // it is dropped before direction is even considered — it is not an unreadable
  // row worth reporting.
  const { latest, undirected } = readInboundEmails([{ isIncoming: true }, {}, null, { created: "not a date", isIncoming: true }]);
  assert.equal(latest, 0);
  assert.equal(undirected, 0);
});

check("an email reply does not spare a sweep, and a sweep-time hold does not consume a batch slot", () => {
  assert.equal(rules.inboundEmailSparesSweep, undefined, "the sweep hold is removed, not left switched on");
  assert.equal(rules.inboundEmailWindowDays, undefined);
  assert.equal(rules.maxEmailChecksPerRun, undefined);
  const src = readFileSync(join(ROOT, "scripts", "battr-audit.mjs"), "utf8");
  assert.doesNotMatch(src, /replyReprieve|inboundEmailSparesSweep|lead replied by email/);
  assert.match(src, /sweepSlotDecision\(/, "the sweep loop asks per lead, after earlier holds, whether a slot is open");
  assert.doesNotMatch(src, /sweepPlan\.heldIds\.has\(lead\.id\)/, "a lead planned behind a hold must still be able to fill the slot");
  assert.match(
    src,
    /actions\.swept\.push\(record\);\s*sweepLog\.sweeps\.push\(record\);\s*counts\.sent \+= 1;/,
    "a sweep counts against the batch only after it lands"
  );
  const doc = readFileSync(join(ROOT, "docs", "battr-rules.md"), "utf8");
  assert.match(doc, /does not spare a sweep/);
  assert.match(doc, /does not consume a batch slot/);

  // The night of 16 Dec: 26 of 30 slots went to leads spared at sweep time, and the
  // queue behind them was not pulled forward. Names here are fake.
  const spared = Array.from({ length: 26 }, (_, i) => ({
    id: i + 1,
    owner: `Agent ${i % 5}`,
    daysSinceTouch: 400 - i,
    name: `Spared Lead ${i + 1}`,
    pond: "Shark Tank",
  }));
  const ready = Array.from({ length: 30 }, (_, i) => ({
    id: 100 + i,
    owner: `Agent ${i % 5}`,
    daysSinceTouch: 200 - i,
    name: `Ready Lead ${i + 1}`,
    pond: "Shark Tank",
  }));
  const filled = fillSweepBatch([...spared, ...ready], {
    perAgent: 10,
    batch: 30,
    pondCap: 40,
    pondOf: (lead) => ({ id: lead.pond, name: lead.pond }),
    skip: (lead) => (lead.id < 100 ? "upcoming appointment" : null),
    orderNote: "most overdue first",
  });
  assert.equal(filled.send.length, 30, "26 sweep-time holds are replaced from the queue");
  assert.ok(filled.send.every((lead) => lead.id >= 100), "a held lead is not one of the 30");
  assert.equal(filled.held.filter((lead) => /upcoming appointment/.test(lead.holdReason)).length, 26);

  // A hold does not use the agent's 10 either: the same agent's later leads fill those slots.
  const agentQueue = [1, 2, 3, 4, 5].map((id) => ({
    id,
    owner: "Agent A",
    daysSinceTouch: 50 - id,
    name: `Agent A Lead ${id}`,
    pond: "Shark Tank",
  }));
  agentQueue.push({ id: 6, owner: "Agent B", daysSinceTouch: 10, name: "Agent B Lead", pond: "Shark Tank" });
  const agentPlan = fillSweepBatch(agentQueue, {
    perAgent: 2,
    batch: 30,
    pondCap: 25,
    pondOf: (lead) => ({ id: lead.pond, name: lead.pond }),
    skip: (lead) => (lead.id <= 2 ? "sweep pond \"Money Time\" not found in FUB" : null),
  });
  assert.deepEqual(agentPlan.send.map((lead) => lead.id), [3, 4, 6]);
  assert.match(agentPlan.held.find((lead) => lead.id === 5).holdReason, /Agent A already has 2 tonight/);

  // A full pond does not leave the nightly batch short when a later lead can go somewhere else.
  // Pre-cutting the first 3 would hold the third Shark Tank lead and leave Money Time waiting.
  const ponds = [
    { id: 1, owner: "Agent A", daysSinceTouch: 40, name: "Pond Lead 1", pond: "Shark Tank" },
    { id: 2, owner: "Agent B", daysSinceTouch: 39, name: "Pond Lead 2", pond: "Shark Tank" },
    { id: 3, owner: "Agent C", daysSinceTouch: 38, name: "Pond Lead 3", pond: "Shark Tank" },
    { id: 4, owner: "Agent D", daysSinceTouch: 37, name: "Pond Lead 4", pond: "Money Time" },
  ];
  const pondPlan = fillSweepBatch(ponds, {
    perAgent: 10,
    batch: 3,
    pondCap: 2,
    pondOf: (lead) => ({ id: lead.pond, name: lead.pond }),
    skip: () => null,
  });
  assert.deepEqual(pondPlan.send.map((lead) => lead.id), [1, 2, 4]);
  assert.match(pondPlan.held.find((lead) => lead.id === 3).holdReason, /per-pond cap reached \(2 to Shark Tank/);

  // A failed sweep must not be counted, or the next lead cannot take the slot.
  const counts = { sent: 0, agents: new Map(), ponds: new Map() };
  const open = sweepSlotDecision(
    { id: 9, owner: "Agent A" },
    counts,
    { perAgent: 10, batch: 1, pondCap: 25, pondOf: () => ({ id: "shark", name: "Shark Tank" }), skip: () => null }
  );
  assert.equal(open.action, "send");
  const stillOpen = sweepSlotDecision(
    { id: 10, owner: "Agent B" },
    counts,
    { perAgent: 10, batch: 1, pondCap: 25, pondOf: () => ({ id: "shark", name: "Shark Tank" }), skip: () => null }
  );
  assert.equal(stillOpen.action, "send", "until a sweep lands, the slot stays open");
});

// ------------------------------------------------------------ filter DSL

console.log("\nUnit — filter DSL");

const c = (over) => ({ crm_pond_id: null, tags_array: ["Buyer"], owner_group_ids: [10, 20], stage: 2, ...over });

check("empty groups mean no constraint", () => {
  assert.equal(evaluateSet({ groups: [] }, c({})), true);
  assert.equal(evaluateSet({ groups: [[]] }, c({})), true);
});

check("OR of ANDs", () => {
  const set = {
    groups: [
      [{ field: "stage", operator: "=", value: 99, value_data_type: "int" }],
      [{ field: "stage", operator: "=", value: 2, value_data_type: "int" }],
    ],
  };
  assert.equal(evaluateSet(set, c({})), true);
});

check("value:null with '=' means IS NULL (not in a pond)", () => {
  assert.equal(evaluateCondition({ field: "crm_pond_id", operator: "=", value: null }, c({})), true);
  assert.equal(evaluateCondition({ field: "crm_pond_id", operator: "=", value: null }, c({ crm_pond_id: 900 })), false);
});

check("value:null with '!=' means IS NOT NULL (the interlock check)", () => {
  const cond = { field: "stamp", operator: "!=", value: null, value_data_type: "text" };
  assert.equal(evaluateCondition(cond, { stamp: "2026-09-01" }), true);
  assert.equal(evaluateCondition(cond, { stamp: null }), false);
});

check("a null timestamp with days_since is infinitely old", () => {
  const overdue = { field: "t", operator: ">", value: 6, transform: { type: "days_since" }, value_data_type: "int" };
  const recent = { field: "t", operator: "<", value: 6, transform: { type: "days_since" }, value_data_type: "int" };
  assert.equal(evaluateCondition(overdue, { t: null }, NOW), true, "never contacted = maximally overdue");
  assert.equal(evaluateCondition(recent, { t: null }, NOW), false);
});

check("days_since compares whole days", () => {
  const cond = { field: "t", operator: ">", value: 6, transform: { type: "days_since" }, value_data_type: "int" };
  assert.equal(evaluateCondition(cond, { t: daysAgo(7) }, NOW), true);
  assert.equal(evaluateCondition(cond, { t: daysAgo(6) }, NOW), false);
});

check("string and number values both coerce for int fields", () => {
  const asString = { field: "stage", operator: "=", value: "2", value_data_type: "int" };
  const asNumber = { field: "stage", operator: "=", value: 2, value_data_type: "int" };
  assert.equal(evaluateCondition(asString, c({})), true);
  assert.equal(evaluateCondition(asNumber, c({})), true);
});

check("IS ANY OF / IS NONE OF", () => {
  assert.equal(evaluateCondition({ field: "stage", operator: "IS ANY OF", value: [2, 98], value_data_type: "int" }, c({})), true);
  assert.equal(evaluateCondition({ field: "stage", operator: "IS NONE OF", value: [2, 98], value_data_type: "int" }, c({})), false);
});

check("CONTAINS ANY / DOES NOT CONTAIN ANY on array columns", () => {
  const excludeImports = { field: "tags_array", operator: "DOES NOT CONTAIN ANY", value: ["Import"], value_data_type: "text" };
  assert.equal(evaluateCondition(excludeImports, c({})), true);
  assert.equal(evaluateCondition(excludeImports, c({ tags_array: ["Import"] })), false);

  const pausedGroup = { field: "owner_group_ids", operator: "DOES NOT CONTAIN ANY", value: [52555], value_data_type: "integer" };
  assert.equal(evaluateCondition(pausedGroup, c({})), true);
  assert.equal(evaluateCondition(pausedGroup, c({ owner_group_ids: [10, 52555] })), false);
});

check("dotted paths resolve into custom_fields", () => {
  const contact = { custom_fields: { fub: { system_lastCommunication: daysAgo(9) } } };
  const cond = {
    field: "custom_fields.fub.system_lastCommunication",
    operator: ">",
    value: 6,
    transform: { type: "days_since" },
    value_data_type: "int",
  };
  assert.equal(evaluateCondition(cond, contact, NOW), true);
});

// --------------------------------------------------- real list rules + interlock

console.log("\nUnit — real list rules");

const hotLeads = listById(1144);
const activeLeads = listById(1105);

const hotLead = (over = {}) =>
  normalizeContact(
    { id: 1, name: "Hot One", created: daysAgo(3), stage: "Lead", tags: [], assignedUserId: 5, assignedTo: "Jason Shawver", ...over },
    { lastOutbound: 0, lastInbound: 0 }
  );

/** Build a contact whose last agent communication was N days ago. */
const quietFor = (days, over = {}) => {
  const contact = hotLead(over);
  contact.custom_fields.fub.system_lastCommunication = daysAgo(days);
  return contact;
};

check("Hot Leads: quiet 3 days is At Risk (threshold is 2, not 7)", () => {
  assert.equal(classifyForList(quietFor(3), hotLeads, NOW), "at_risk");
});

check("Hot Leads: quiet 5 days but never warned is only At Risk", () => {
  const contact = quietFor(5);
  contact.custom_fields.fub.customBattrAtRiskSince = null;
  assert.equal(classifyForList(contact, hotLeads, NOW), "at_risk", "the interlock blocks escalation");
});

check("Hot Leads: quiet 5 days AND previously warned is Neglected", () => {
  const contact = quietFor(5);
  contact.custom_fields.fub.customBattrAtRiskSince = "2026-08-28";
  assert.equal(classifyForList(contact, hotLeads, NOW), "neglected");
});

check("Hot Leads: an imported lead is not in the list at all", () => {
  assert.equal(classifyForList(quietFor(5, { tags: ["Import"] }), hotLeads, NOW), null);
});

check("Hot Leads: a lead already in a pond is not in the list", () => {
  assert.equal(classifyForList(quietFor(5, { assignedPondId: 900 }), hotLeads, NOW), null);
});

check("Active Leads uses its own 6/9 thresholds, not Hot Leads' 2/4", () => {
  const base = { id: 2, created: daysAgo(40), stage: "Lead", tags: [], assignedUserId: 5, lastVisit: daysAgo(2) };
  const at = normalizeContact(base, { lastOutbound: 0 });
  at.custom_fields.fub.system_lastCommunication = daysAgo(7);
  assert.equal(classifyForList(at, activeLeads, NOW), "at_risk", "7 days is past 6 but short of 9");

  const neg = normalizeContact(base, { lastOutbound: 0 });
  neg.custom_fields.fub.system_lastCommunication = daysAgo(10);
  assert.equal(classifyForList(neg, activeLeads, NOW), "neglected");
});

check("the sweep is fed by the active profile's lists — Battr's six by default — and the extended set stays defined", () => {
  const { ids, resolved } = memberListsOf(lists.find((l) => l.audit_type === "combined_contact_lists"));
  assert.equal(rules.profile, "battr", "the audit runs Battr's rules until Mike says otherwise (19 Nov 2026)");
  assert.deepEqual([...ids].sort(), [...PROFILE_MEMBER_IDS[rules.profile]].sort());
  assert.deepEqual(
    resolved.map((l) => l.name).sort(),
    ["😎 Bi-Weekly Nurture", "🌤️ Warm Back Up", "🌱 Monthly Nurture", "🌶️ Hot Leads", "🔥 Weekly Nurture", "👀 Quarterly Nurture"].sort()
  );
  // The 17 Nov lists are not deleted: switching rules.profile to "extended" brings them back.
  assert.equal(PROFILE_MEMBER_IDS.extended.length, 12);
  assert.deepEqual(PROFILE_MEMBER_IDS.battr.filter((id) => !PROFILE_MEMBER_IDS.extended.includes(id)), [], "extended contains every Battr list");
  const names = PROFILE_MEMBER_IDS.extended.map((id) => listById(id)?.name);
  assert.ok(names.every(Boolean), "every extended list id resolves");
  for (const n of ["📅 Appointment Set", "🤝 Met with Customer", "🏡 Showing Homes", "🕳️ Nurture — no timeframe", "💼 Submitting Offers (nudge only)", "🗣️ Spoke with Customer — no timeframe"]) {
    assert.ok(names.includes(n), `${n} is in the extended set`);
  }
});

check("live-pipeline lists: nudge at 5 days (4 for Appointment Set since 10 Dec, 3 for showings), 3 days later is the second line, and no live deal stage", () => {
  const get = (name) => lists.find((l) => l.name === name);
  const days = (set) => (set.groups.flat().find((c) => c.transform?.type === "days_since")).value;
  const stageOf = (l) => l.list_filters.groups[0].find((c) => c.field === "stage_name").value;
  assert.deepEqual([days(get("🤝 Met with Customer").at_risk_filters), days(get("🤝 Met with Customer").neglected_filters)], [5, 8]);
  assert.deepEqual([days(get("📅 Appointment Set").at_risk_filters), days(get("📅 Appointment Set").neglected_filters)], [4, 7], "Mike, 10 Dec 2026: Appointment Set is 4 / 7");
  assert.deepEqual([days(get("🏡 Showing Homes").at_risk_filters), days(get("🏡 Showing Homes").neglected_filters)], [3, 6]);
  const covered = ["📅 Appointment Set", "🤝 Met with Customer", "🏡 Showing Homes"].flatMap((n) => stageOf(get(n)));
  for (const live of ["Submitting Offers", "Listing Agreement", "Active Listing", "Under Contract", "Pending", "Closed"]) {
    assert.ok(!covered.includes(live), `${live} is a live deal and must never be swept`);
  }
  // The sweep still needs the warn-first stamp.
  assert.ok(JSON.stringify(get("🏡 Showing Homes").neglected_filters).includes("customBattrAtRiskSince"));
});

check("no report-only list can ever reach the sweep", () => {
  // The guarantee, stated once: Team Leads is the only list that acts, and none
  // of the monitoring lists is a member of it. Battr's CLEAN UP list holds 4,200
  // records against Team Leads' 866 — adding it would sweep 3,860 leads Battr
  // has never touched.
  const { ids } = memberListsOf(lists.find((l) => l.audit_type === "combined_contact_lists"));
  for (const list of reportOnlyLists()) {
    assert.ok(!ids.includes(list.id), `${list.name} must never feed the sweep list`);
  }
  const runtimeIds = memberListsOf(combinedWithMembers(lists.find((l) => l.audit_type === "combined_contact_lists"), extraMemberIds(rules, true))).ids;
  for (const list of reportOnlyLists()) {
    assert.ok(!runtimeIds.includes(list.id), `${list.name} must never join the runtime member list either`);
  }
  assert.ok(!runtimeIds.includes(1145), "CLEAN UP stays report-only");
  assert.ok(reportOnlyLists().length >= 5, "all of Battr's monitoring lists are modelled");
});

check("the CLEAN UP list matches Battr's rule: at risk >15 days, neglected >30", () => {
  // Read off Battr's rule screen, not inferred.
  const at = (days) =>
    classifyForList(
      normalizeContact(
        { id: 500, stage: "Nurture", created: daysAgo(400), assignedUserId: 5, assignedTo: "Some Agent", tags: [] },
        { lastOutbound: new Date(daysAgo(days)).getTime(), lastInbound: 0 }
      ),
      listById(1145),
      NOW
    );
  assert.equal(at(14), "compliant");
  assert.equal(at(16), "at_risk");
  assert.equal(at(29), "at_risk");
  assert.equal(at(31), "neglected");
});

check("a neglected CLEAN UP lead is reported and nothing else happens to it", () => {
  // Every action bucket on Battr's rule is empty — no note, no sweep, no alert.
  // Ours is the same: the list is not a member of the combined list, so nothing
  // in the action path ever sees it.
  const list = listById(1145);
  assert.equal(list.report_only, true);
  assert.equal(list.at_risk_actions, undefined);
  assert.equal(list.neglected_actions, undefined);
  assert.equal(list.list_level_actions, undefined);
});

check("a lead with a real timeframe is not in the CLEAN UP list", () => {
  const known = normalizeContact(
    { id: 502, stage: "Nurture", timeframe: "0-3 months", created: daysAgo(200), assignedUserId: 5, tags: [] },
    { lastOutbound: new Date(daysAgo(45)).getTime(), lastInbound: 0 }
  );
  assert.equal(classifyForList(known, listById(1145), NOW), null);
  known.custom_fields.fub.customBattrAtRiskSince = daysAgo(2);
  assert.equal(classifyForList(known, listById(1106), NOW), "neglected");
});

check("a channel FUB refuses in bulk is reported, not thrown and not skipped", async () => {
  // Confirmed live: FUB answers GET /v1/textMessages with 400 unless a person,
  // thread or number is named. Throwing loses the whole audit; skipping is
  // worse — every lead an agent has only ever texted then reads as never
  // contacted, and the sweep takes it off the agent who worked it.
  const client = new FubClient("k", { dry: true, log: () => {} });
  client.paginate = async (path) => {
    if (path === "/textMessages") {
      throw new Error('FUB GET /textMessages → 400: {"errorMessage":"personId, threadId, phone ... must be specified"}');
    }
    return [{ personId: 1, created: new Date().toISOString(), isIncoming: false }];
  };

  const activity = await client.activity(new Date().toISOString());
  assert.equal(activity.calls.length, 1, "the channel that works still comes back");
  assert.equal(activity.texts.length, 0);
  assert.equal(activity.unavailable.length, 1);
  assert.equal(activity.unavailable[0].channel, "texts");
  assert.match(activity.unavailable[0].reason, /must be specified/);
});

check("an unusable touch signal holds the NUDGE, not just the sweep", () => {
  // Run 2026-09-04-e1vs held all 55 sweeps for this reason and still wrote 8
  // nudges. Wrong half. A nudge stamps `Battr At Risk Since`, and that stamp is
  // the whole of the warn-first interlock — a wrong nudge tonight arms a wrong
  // sweep tomorrow. Asserted on the engine source because the gate is a single
  // expression there and nothing else can prove it stayed correct.
  const src = readFileSync(join(ROOT, "scripts", "battr-audit.mjs"), "utf8");
  assert.match(
    src,
    /const touchUsable =\s*touchIncomplete\.length === 0 \|\| \(backfillsComplete && rules\.sweepOnBackfilledTexts === true\);/,
    "acting is allowed only with no gaps at all, or a COMPLETE backfill plus an explicit opt-in"
  );

  // EVERY backfill, not just the text one. This read `textBackfill?.complete`
  // alone until 24 Sep, which meant an email pass that could not tell a manual
  // send from an action-plan send pushed its gap onto `touchIncomplete` and was
  // then overruled by texts having gone fine. The brake did not reach the
  // pedal. It cost nothing on the night it shipped, because sweeps were off for
  // an unrelated reason — which is how a fault like that survives to the day
  // the flag flips.
  assert.match(src, /const backfills = \[textBackfill, emailBackfill\]\.filter\(Boolean\);/, "both passes are considered");
  assert.match(
    src,
    /backfills\.every\(\(b\) => b\.complete === true\)/,
    "one incomplete backfill must be enough to hold every action"
  );
  assert.ok(!/textBackfill\?\.complete === true \|\|/.test(src), "no path may treat texts alone as sufficient");
  assert.match(
    src,
    /const nudgesAllowedToday = isDayAllowed\(rules\.nudgeDayFilter[^)]*\)[^;]*&& touchUsable;/,
    "the nudge gate must carry the same touchUsable condition as the sweep gate"
  );
  assert.match(src, /const sweepsAllowedToday = isDayAllowed\(rules\.sweepDayFilter[^)]*\)[^;]*&& touchUsable;/);
});

check("the backfill cap cannot ration a normal night", () => {
  // The 14 Sep run skipped its backfill because 420 actionable leads exceeded
  // a cap of 200 — and there were 420 precisely BECAUSE texts were unreadable.
  // The cap blocked its own fix. It is a runaway guard, so it must sit above
  // any audit list we have ever seen, derived from the record rather than
  // eyeballed.
  const biggestNight = Math.max(...TIMELINE.map((n) => n.total));
  assert.ok(
    rules.maxTextBackfill > biggestNight,
    `maxTextBackfill (${rules.maxTextBackfill}) must exceed the largest observed audit list (${biggestNight}) — ` +
      `below that it rations normal operation instead of catching a broken membership rule`
  );
  // And our own run audited 909, more than any Battr night on record.
  assert.ok(rules.maxTextBackfill >= 909, "our own 14 Sep run audited 909; the cap must clear that too");
});

check("agent digests say plainly when leads will be moved: a date, the next nightly check, or not yet", () => {
  const base = { agent: "A", agentId: 1, atRisk: [], neglected: [{ id: 1, name: "X Lead", daysSinceTouch: 20 }], swept: [], unanswered: [] };
  const held = renderDigestText({ ...base, sweepsStartOn: "2026-11-20" });
  assert.match(held, /WAY OVERDUE \(1\)/);
  assert.match(held, /moved out of your name to the team pond on the night of Fri, Nov 20/);
  assert.doesNotMatch(held, /next nightly check/);
  assert.match(renderDigestHtml({ ...base, sweepsStartOn: "2026-11-20" }), /Way overdue \(1\)[\s\S]*on the night of Fri, Nov 20/);
  assert.match(renderDigestText({ ...base, sweepsStartOn: null }), /at the next nightly check/);
  assert.doesNotMatch(held, /swept|sweeping/i, "no internal jargon in what an agent reads");
});

check("every agent email carries the sweep start date until sweeping runs, and only once", () => {
  const quiet = { agent: "Patty Cierley", agentId: 1, atRisk: [{ id: 1, name: "A Lead", daysSinceTouch: 40 }], neglected: [], swept: [], unanswered: [] };
  const notice = /Heads up: starting the night of Tue, Dec 1, any lead that has been flagged and still has not been contacted will be moved out of your name to the team pond\./;
  assert.match(renderDigestText({ ...quiet, sweepsStartOn: "2026-12-01" }), notice);
  assert.match(renderDigestHtml({ ...quiet, sweepsStartOn: "2026-12-01" }), notice);
  // Already running, or no date: no heads-up.
  assert.doesNotMatch(renderDigestText({ ...quiet, sweepsStartOn: null }), /Heads up/);
  assert.doesNotMatch(renderDigestText({ ...quiet, sweepsStartOn: "2027-01-01" }), /Heads up/, "a paused date is not announced");
  // An agent with way-overdue leads is told in that section, not twice.
  const overdue = renderDigestText({ ...quiet, neglected: [{ id: 2, name: "Old Lead", daysSinceTouch: 90 }], sweepsStartOn: "2026-12-01" });
  assert.doesNotMatch(overdue, /Heads up/);
  assert.match(overdue, /on the night of Tue, Dec 1/);
});

check("Submitting Offers is nudge-only; Listing Agreement, Active Listing and Under Contract are not audited", () => {
  const offers = lists.find((l) => l.name === "💼 Submitting Offers (nudge only)");
  assert.deepEqual(offers.neglected_filters.groups, [], "no neglected tier, so it can never be swept");
  assert.equal((offers.at_risk_filters.groups.flat().find((c) => c.transform?.type === "days_since")).value, 2);
  const members = memberListsOf(lists.find((l) => l.audit_type === "combined_contact_lists")).resolved;
  const stages = members.flatMap((l) => l.list_filters.groups.flat().filter((c) => c.field === "stage_name").flatMap((c) => c.value));
  for (const s of ["Listing Agreement", "Active Listing", "Under Contract", "Pending", "Closed"]) {
    assert.ok(!stages.includes(s), `${s} must not be audited`);
  }
});

check("no-timeframe Nurture: nudged at 30 days, sweepable at 33, and the nightly nudge cap is on", () => {
  const l = lists.find((x) => x.id === 1163);
  const days = (set) => (set.groups.flat().find((c) => c.transform?.type === "days_since")).value;
  assert.deepEqual([days(l.at_risk_filters), days(l.neglected_filters)], [30, 33]);
  assert.ok(rules.maxNoTimeframeNudgesPerRun > 0 && rules.maxNoTimeframeNudgesPerRun <= 300);
});

check("blank-timeframe lists join the team sweep without switching on the extended profile", () => {
  assert.equal(rules.profile, "battr");
  assert.equal(rules.blankTimeframeSweeps, true);
  assert.deepEqual(BLANK_TIMEFRAME_LIST_IDS, [1163, 1165]);
  const configured = lists.find((l) => l.audit_type === "combined_contact_lists");
  assert.deepEqual([...memberListsOf(configured).ids].sort(), [...PROFILE_MEMBER_IDS.battr].sort(), "configured membership stays Battr's six");
  const runtime = memberListsOf(combinedWithMembers(configured, extraMemberIds(rules, true))).ids;
  assert.ok(runtime.includes(1163) && runtime.includes(1165), "1163 and 1165 join at runtime");
  assert.ok(runtime.includes(1160), "Appointment Set still joins");
  for (const id of [1161, 1162, 1164, 1145]) {
    assert.ok(!runtime.includes(id), `${id} stays off the combined list`);
  }
  const off = extraMemberIds({ ...rules, blankTimeframeSweeps: false }, true);
  assert.deepEqual(off, [1160], "the switch takes only the blank-timeframe lists off");
  const days = (set) => (set.groups.flat().find((c) => c.transform?.type === "days_since")).value;
  assert.deepEqual([days(listById(1163).at_risk_filters), days(listById(1163).neglected_filters)], [30, 33]);
  assert.deepEqual([days(listById(1165).at_risk_filters), days(listById(1165).neglected_filters)], [7, 10]);
  const blankNurture = normalizeContact(
    { id: 801, stage: "Nurture", created: daysAgo(400), assignedUserId: 13, assignedTo: "Kenny Chung", tags: [] },
    { lastOutbound: new Date(daysAgo(34)).getTime(), lastInbound: 0 }
  );
  blankNurture.custom_fields.fub.customBattrAtRiskSince = daysAgo(5);
  assert.equal(classifyForList(blankNurture, listById(1163), NOW), "neglected");
  const unwarned = normalizeContact(
    { id: 802, stage: "Nurture", created: daysAgo(400), assignedUserId: 13, assignedTo: "Kenny Chung", tags: [] },
    { lastOutbound: new Date(daysAgo(40)).getTime(), lastInbound: 0 }
  );
  assert.equal(classifyForList(unwarned, listById(1163), NOW), "at_risk", "warn-first: unwarned is not sweepable");
  const blankSpoke = normalizeContact(
    { id: 803, stage: "Spoke with Customer", created: daysAgo(400), assignedUserId: 13, assignedTo: "Kenny Chung", tags: [] },
    { lastOutbound: new Date(daysAgo(11)).getTime(), lastInbound: 0 }
  );
  blankSpoke.custom_fields.fub.customBattrAtRiskSince = daysAgo(4);
  assert.equal(classifyForList(blankSpoke, listById(1165), NOW), "neglected");
  const noPlans = normalizeContact(
    { id: 804, stage: "Nurture", timeframeId: 5, created: daysAgo(400), assignedUserId: 13, assignedTo: "Kenny Chung", tags: [] },
    { lastOutbound: new Date(daysAgo(40)).getTime(), lastInbound: 0 }
  );
  assert.equal(classifyForList(noPlans, listById(1163), NOW), null, "No Plans is not a blank timeframe");
  assert.equal(classifyForList({ ...noPlans, stage_name: "Spoke with Customer" }, listById(1165), NOW), null);
  const soiBlank = { source_list_ids: [1163], owner: "Angel Angelov" };
  assert.equal(isBlankTimeframeOnlyRecord(soiBlank), true);
  assert.equal(isSoiAgent(soiBlank.owner, rules), true);
  const src = readFileSync(join(ROOT, "scripts", "battr-audit.mjs"), "utf8");
  assert.match(src, /blankNudgeQueue/, "blank-timeframe nudges stay off the team nudge queue");
  assert.match(src, /soiBlankOffTeam/, "SOI-owned blank-timeframe leads stay off the team lists");
  const doc = readFileSync(join(ROOT, "docs", "battr-rules.md"), "utf8");
  assert.match(doc, /blankTimeframeSweeps/);
  assert.match(doc, /8f\. Team Agents: blank-timeframe/);
  assert.match(doc, /"No Plans".*not a blank/s);
});

check("NOCONTACT leads move to Missed Opportunities (early stages only) and are never nudged or emailed", () => {
  assert.deepEqual(rules.noContactTags, ["NOCONTACT"]);
  assert.match(rules.noContactPond, /missed opportunities/i);
  for (const live of ["Appointment Set", "Met with Customer", "Showing Homes", "Submitting Offers", "Under Contract", "Closed"]) {
    assert.ok(!rules.noContactStages.includes(live), `${live} must never be moved on a tag`);
  }
  const src = readFileSync(join(ROOT, "scripts", "battr-audit.mjs"), "utf8");
  assert.match(src, /if \(isNoContactLead\(lead\)\) continue;/, "no nudge");
  assert.match(src, /!\(isNoContactLead\(r\) && !sweptIds\.has\(r\.id\)\)/, "not in the agent digests");
  assert.match(src, /!sweepsOnHold && sweepsAllowedToday && only === null\) \{\n    const moPond/, "same gates as a sweep");
  assert.match(rules.noContactNote({ pondName: "Missed Opportunities", previousOwner: "A B" }), /NOCONTACT/);
});

check("agent-facing notes, tasks, and the FUB client use LeadSweep, not Battr", () => {
  const sample = { pondName: "Shark Tank", previousOwner: "A B", daysSinceTouch: 15, atRiskSince: "2026-08-19" };
  assert.match(rules.sweepNote(sample), /^LeadSweep: swept to the Shark Tank pond/);
  assert.match(rules.dncSweepNote(sample), /^LeadSweep: swept to the Shark Tank pond/);
  assert.match(rules.noContactNote({ pondName: "Missed Opportunities", previousOwner: "A B" }), /^LeadSweep: moved to the Missed Opportunities pond/);
  assert.doesNotMatch(rules.sweepNote(sample), /Battr/);
  assert.doesNotMatch(rules.dncSweepNote(sample), /Battr/);
  assert.doesNotMatch(rules.noContactNote({ pondName: "Missed Opportunities", previousOwner: "A B" }), /Battr/);

  const fubSrc = readFileSync(join(ROOT, "scripts", "battr", "fub.mjs"), "utf8");
  assert.match(fubSrc, /const SYSTEM = "TheRolandTeamLeadSweep"/);
  assert.match(fubSrc, /subject = "LeadSweep audit"/);
  assert.doesNotMatch(fubSrc, /TheRolandTeamBattr/);
  assert.doesNotMatch(fubSrc, /subject = "Battr audit"/);

  const alertsSrc = readFileSync(join(ROOT, "scripts", "battr", "alerts.mjs"), "utf8");
  assert.match(alertsSrc, /LeadSweep: \$\{total\} of your leads need a call or text/);
  assert.match(alertsSrc, /"LeadSweep: your at-risk leads"/);
  assert.doesNotMatch(alertsSrc, /Battr: \$\{total\}/);
  assert.doesNotMatch(alertsSrc, /"Battr: your at-risk leads"/);

  const auditSrc = readFileSync(join(ROOT, "scripts", "battr-audit.mjs"), "utf8");
  assert.match(auditSrc, /LeadSweep: sweep reversed — restored to/);
  assert.doesNotMatch(auditSrc, /Battr: sweep reversed/);
});

check("Spoke with Customer: no timeframe is 7/10, with a timeframe it follows the timeframe lists; Lead/Attempted over 10 days is 5/8", () => {
  const days = (set) => (set.groups.flat().find((c) => c.transform?.type === "days_since")).value;
  const spoke = lists.find((l) => l.id === 1165);
  assert.deepEqual([days(spoke.at_risk_filters), days(spoke.neglected_filters)], [7, 10]);
  const spokeConds = spoke.list_filters.groups[0];
  assert.ok(spokeConds.some((c) => c.field.endsWith("system_timeframe") && c.operator === "=" && c.value === null), "only Spoke with Customer with NO timeframe");
  const warm = lists.find((l) => l.id === 1104);
  assert.deepEqual([days(warm.at_risk_filters), days(warm.neglected_filters)], rules.profile === "extended" ? [5, 8] : [10, 13], "Warm Back Up is Battr's 10/13 (5/8 in the extended profile)");
  const stageOf = (id) => lists.find((l) => l.id === id).list_filters.groups[0].find((c) => c.field === "stage_name").value;
  // With a timeframe, Spoke with Customer is judged with Nurture, as it always was.
  for (const id of [1106, 1107, 1108, 1109]) {
    assert.deepEqual(stageOf(id), ["Nurture", "Spoke with Customer"], `list ${id} keeps Spoke with Customer`);
  }
  assert.deepEqual(stageOf(1163), ["Nurture"], "no-timeframe Nurture is Nurture only");
  assert.deepEqual([days(lists.find((l) => l.id === 1106).at_risk_filters), days(lists.find((l) => l.id === 1109).at_risk_filters)], [10, 93]);
});

check("sweeping has a start date: nudges only before it, and the gate sits beside the pinned ones", () => {
  assert.match(rules.sweepsStartOn, /^\d{4}-\d{2}-\d{2}$/, "a PT date, or null to remove the gate");
  const src = readFileSync(join(ROOT, "scripts", "battr-audit.mjs"), "utf8");
  assert.match(src, /const sweepsOnHold = Boolean\(rules\.sweepsStartOn\) && ptDate\(AUDIT_DAY\) < rules\.sweepsStartOn;/);
  assert.match(src, /&& !sweepsOnHold && sweepsAllowedToday && only === null\)/, "the sweep loop honours the hold");
  assert.match(src, /sweepsRan: sweepsAllowedToday && !sweepsOnHold/, "the report says sweeps did not run");
});

check("a per-person backfill cannot switch sweeping on by itself", () => {
  // The backfill restores a complete touch index, which removes the REASON
  // sweeps are held. Turning that into permission to sweep takes the number of
  // leads that can move from zero to non-zero, so it is a human's call. This
  // asserts the opt-in is off and that a complete backfill alone is not enough.
  assert.equal(rules.sweepOnBackfilledTexts, true, "Mike turned the opt-in on 17 Nov 2026 (Battr cancelled); set it false to hold sweeps again");

  const src = readFileSync(join(ROOT, "scripts", "battr-audit.mjs"), "utf8");

  // `touchComplete` (diagnostics) and `touchUsable` (permission) must be
  // different expressions — collapsing them is exactly the mistake this guards.
  const complete = src.match(/const touchComplete = (.+);/)?.[1];
  const usable = src.match(/const touchUsable =\s*([\s\S]+?);\n/)?.[1];
  assert.ok(complete && usable, "both conditions must exist to be compared");
  assert.notEqual(
    complete.replace(/\s+/g, " ").trim(),
    usable.replace(/\s+/g, " ").trim(),
    "reporting the gap as closed is not the same as permission to act on it"
  );
  assert.ok(
    !complete.includes("sweepOnBackfilledTexts"),
    "the diagnostic must not depend on the opt-in, or the report goes quiet when it is off"
  );
  assert.ok(usable.includes("sweepOnBackfilledTexts"), "permission must depend on the opt-in");

  // A failed lookup must never read as "no contact": that lead is held as unverified,
  // and if lookups fail wholesale (more than rules.maxUnverifiedShare) the whole night
  // is held. (This used to be `failed === 0`, which held every lead for one failure.)
  assert.match(src, /complete: !systemic/, "only a systemic lookup failure makes the whole pass incomplete");
  assert.match(src, /unverified\.set\(cand\.id, why\.join/, "a failed lookup holds THAT lead, never reads as no contact");
});

check("folding touches only ever moves last-touch forward", () => {
  // This is the property that makes the backfill safe to run before the sweep
  // decision: it can move a lead from neglected toward compliant, never the
  // reverse, so no lead becomes newly sweepable because of it.
  const index = new Map();
  const t2 = new Date("2026-09-10T12:00:00Z").getTime();
  const t1 = new Date("2026-09-02T12:00:00Z").getTime();

  foldTouches(index, [{ personId: 7, created: new Date(t2).toISOString(), isIncoming: false }]);
  assert.equal(index.get(7).lastOutbound, t2);

  // An OLDER row must not drag the timestamp back.
  foldTouches(index, [{ personId: 7, created: new Date(t1).toISOString(), isIncoming: false }]);
  assert.equal(index.get(7).lastOutbound, t2, "an older message cannot un-touch a lead");

  // Inbound and outbound are tracked apart, and both only advance.
  foldTouches(index, [{ personId: 7, created: new Date(t1).toISOString(), isIncoming: true }]);
  assert.equal(index.get(7).lastInbound, t1);
  assert.equal(index.get(7).lastOutbound, t2, "an inbound row must not disturb the outbound clock");

  // Undated and id-less rows are skipped rather than counted as "now".
  foldTouches(index, [{ personId: 7 }, { created: new Date().toISOString() }]);
  assert.equal(index.get(7).lastOutbound, t2);
  assert.equal(index.size, 1, "a row with no person is not a touch");
});

check("an unusable touch signal WITHHOLDS the agent digests", () => {
  // The same run would have emailed thirteen agents that their leads were
  // "sweeping" — one of them that eighteen of hers were going — on a night it
  // swept nothing and had already printed that it could not trust the counts.
  const src = readFileSync(join(ROOT, "scripts", "battr-audit.mjs"), "utf8");
  assert.match(src, /const digests = touchUsable\s*\?\s*buildAgentDigests\(/);
  assert.match(src, /agent digests WITHHELD/);
  assert.match(src, /what: "agent alerts"/, "and the withholding is recorded as a skip, not silent");
});

check("sweeps route by lead age, as Battr's rule screen says", () => {
  // "Pond Assignments", read off the screen 23 Sep 2026:
  //     Money Time (Leads No More than 10 Days Old)   Created Days Ago < 11
  //     Shark Tank (>10 Days)                         Created Days Ago > 10
  // Confirmed in words by Battr's account manager the same day.
  assert.deepEqual(rules.sweepPondRules, [
    { pond: "Money Time", maxCreatedDaysAgo: 10 },
    { pond: "Shark Tank", minCreatedDaysAgo: 11 },
  ]);

  const at = (days) => Date.now() - days * 86400000;
  for (const [days, expected] of [[0, "Money Time"], [1, "Money Time"], [10, "Money Time"], [11, "Shark Tank"], [400, "Shark Tank"]]) {
    assert.equal(pondForLead(new Date(at(days)).toISOString(), rules).pondName, expected, `${days}d old`);
  }

  // The boundary is the whole point: "no more than 10 days old" includes day
  // 10 and excludes day 11. Off by one here puts a fresh lead in the pond of
  // 26,900 stale ones, where nobody will look at it again.
  assert.equal(pondForLead(new Date(at(10)).toISOString(), rules).pondName, "Money Time");
  assert.equal(pondForLead(new Date(at(11)).toISOString(), rules).pondName, "Shark Tank");
});

check("lead age counts whole elapsed days, and never runs negative", () => {
  // The rule reads "Created Days Ago", so a lead created 10 days and 23 hours
  // ago is 10 days old, not 11 — flooring, not rounding. Rounding would push
  // leads across the boundary a day early and into the wrong pond.
  const now = Date.parse("2026-09-23T12:00:00Z");
  assert.equal(ageInDays("2026-09-23T11:00:00Z", now), 0, "an hour old is day 0");
  assert.equal(ageInDays("2026-09-13T13:00:00Z", now), 9, "10 days minus an hour is still day 9");
  assert.equal(ageInDays("2026-09-13T11:00:00Z", now), 10, "10 days and an hour is day 10");
  assert.equal(ageInDays("2026-09-12T11:00:00Z", now), 11, "and 11 days crosses into Shark Tank");

  // FUB has returned future-dated records before. A negative age must not wrap
  // into a huge number and route a brand-new lead to the stale pond.
  assert.equal(ageInDays("2026-09-24T12:00:00Z", now), 0, "a future date clamps to 0");
  assert.equal(pondForLead("2026-09-24T12:00:00Z", rules, now).pondName, "Money Time");
});

check("a lead with no readable creation date is not assumed to be new", () => {
  // An age rule cannot match a lead with no age. Guessing "new" would route a
  // stale lead into the pond reserved for fresh ones, which is the one
  // direction this mistake actually costs something.
  for (const bad of [null, undefined, "", "not a date"]) {
    const routed = pondForLead(bad, rules);
    assert.equal(routed.pondName, rules.sweepPond, `${JSON.stringify(bad)} falls back`);
    assert.equal(routed.ageDays, null);
    assert.match(routed.fallback, /no readable created date/, "and says why, rather than looking deliberate");
  }
  assert.equal(rules.sweepPond, "Shark Tank", "the fallback is the pond stale leads already go to");
});

check("a bound sweep cap is reported in the summary, not buried", () => {
  // Battr processed 45 neglected on Tuesday 8 Sep against 7 on Wednesday 2 Sep:
  // sweeps run Tue-Fri, so Tuesday clears three days of backlog. A cap of 30
  // therefore binds on Tuesdays, and the day it binds is the day to say so.
  const src = readFileSync(join(ROOT, "scripts", "battr-audit.mjs"), "utf8");
  assert.match(src, /const cappedOut = actions\.heldBack\.filter\(\(h\) => \/sweep cap\/\.test/);
  assert.match(src, /per-run sweep cap held back/);
  assert.equal(rules.maxSweepsPerRun, 30, "unchanged — raising it widens what can be swept");
});

check("the report header separates the audited population from the raw pull", () => {
  // The committed report said "53786 leads audited". That was the database, not
  // the audit list — Battr's equivalent number is 866.
  const src = readFileSync(join(ROOT, "scripts", "battr-audit.mjs"), "utf8");
  assert.match(src, /const audited = results\.filter\(\(r\) => r\.status !== "excluded"\)\.length;/);
  assert.match(src, /leads audited\*\* of \$\{population\} pulled/);
});

check("a real error still fails the run", async () => {
  // Only a 400 means "this endpoint needs a filter". Anything else is a genuine
  // failure and must not be swallowed as a missing channel.
  const client = new FubClient("k", { dry: true, log: () => {} });
  client.paginate = async () => {
    throw new Error("FUB GET /calls failed after 5 retries (503)");
  };
  await assert.rejects(() => client.activity(new Date().toISOString()), /503/);
});

check("a sample read stops at the sample size", async () => {
  // people() used to ignore its options argument, so inspect.mjs asking for 40
  // contacts pulled all fifty-odd thousand — hundreds of API calls for a
  // three-record printout, and slow enough to look like a hang.
  const rows = Array.from({ length: 250 }, (_, i) => ({ id: i }));
  let pages = 0;
  const fake = {
    paginate: FubClient.prototype.paginate,
    request: async () => {
      pages++;
      return { people: rows.slice(0, 100), _metadata: { nextLink: "https://x/next", total: 250 } };
    },
    log: () => {},
  };
  const out = await fake.paginate.call(fake, "/people", {}, { max: 40 });
  assert.equal(out.length, 40);
  assert.equal(pages, 1, "one page was enough for 40 rows");
});

check("a substring match is a substring match, and array membership is not", () => {
  // The bug this replaced: CONTAINS ANY compares WHOLE values, so
  // CONTAINS ANY ["Ylopo"] against a source named "Ylopo Seller" is false, and
  // the list reports zero without erroring. MATCHES ANY is the substring test.
  const c = { source_normalized: "Ylopo Seller" };
  const cond = (operator, value) => ({ field: "source_normalized", operator, value, value_data_type: "text" });

  assert.equal(evaluateCondition(cond("CONTAINS ANY", ["Ylopo"]), c), false, "array membership, by design");
  assert.equal(evaluateCondition(cond("MATCHES ANY", ["Ylopo"]), c), true);
  assert.equal(evaluateCondition(cond("MATCHES ANY", ["ylopo"]), c), true, "case-insensitive");
  assert.equal(evaluateCondition(cond("MATCHES ANY", ["Zillow"]), c), false);
  assert.equal(evaluateCondition(cond("DOES NOT MATCH ANY", ["Zillow"]), c), true);
  assert.equal(evaluateCondition(cond("MATCHES ANY", ["Ylopo"]), { source_normalized: "" }), false, "a missing source matches nothing");
  assert.equal(evaluateCondition(cond("DOES NOT MATCH ANY", ["Ylopo"]), { source_normalized: "" }), true);
});

check("NO LIST IS SILENTLY EMPTY — every list matches a contact it should", () => {
  // The failure this project keeps hitting is a rule that returns nothing while
  // looking healthy: a mis-guessed field name, a wrong operator, an id that
  // matches nobody. Each list gets one contact built to fall inside it. If a
  // rule stops selecting anyone, this fails instead of the list quietly
  // reporting zero forever.
  const build = (over, quietDays) =>
    normalizeContact(
      { id: 900, assignedUserId: 5, assignedTo: "Some Agent", tags: [], created: daysAgo(400), ...over },
      { lastOutbound: new Date(daysAgo(quietDays)).getTime(), lastInbound: 0 }
    );

  const cases = [
    [1144, build({ stage: "Lead", created: daysAgo(3), source: "Zillow Flex" }, 5), "Hot Leads"],
    [1104, build({ stage: "Attempted Contact", source: "Realtor.com" }, 20), "Warm Back Up"],
    [1106, build({ stage: "Nurture", timeframe: "0-3 months" }, 20), "Weekly Nurture"],
    [1107, build({ stage: "Nurture", timeframe: "3-6 months" }, 25), "Bi-Weekly"],
    [1108, build({ stage: "Nurture", timeframe: "6-12 months" }, 40), "Monthly"],
    [1109, build({ stage: "Nurture", timeframe: "12+ months" }, 100), "Quarterly"],
    [1145, build({ stage: "Nurture" }, 40), "CLEAN UP: Nurtures No Timeframe"],
    // Corrected 3 Sep 2026 from Battr's rule screens: 1146 is a STAGE list, and
    // 1147 / 1148 are INTENT TAG lists rather than the source lists we had. The
    // fixtures move with the rules, which is the point of this check — each one
    // is a contact built to fall inside the list as it is actually defined.
    [1146, build({ stage: "Sphere" }, 200), "Sphere & Past Clients"],
    [1147, build({ stage: "Lead", tags: ["HANDRAISER"] }, 40), "YLOPO IMPORTANT"],
    [1148, build({ stage: "Lead", tags: ["Zillow High Intent Buyer"], lastActivity: daysAgo(2) }, 20), "Zillow Important"],
    [1150, build({ stage: "Lead", tags: ["AI_ENGAGED"] }, 40), "AI TEXT REPLIES"],
    [1105, build({ stage: "Spoke with Customer", lastVisit: daysAgo(2) }, 20), "Active Leads"],
    [1149, build({ stage: "Under Contract" }, 40), "Current & Upcoming Clients"],
  ];

  for (const [id, contact, label] of cases) {
    const status = classifyForList(contact, listById(id), NOW);
    assert.ok(status !== null, `${label} (${id}) selected nobody — its rule matches no contact`);
    assert.notEqual(status, "compliant", `${label} (${id}) never flags — check its thresholds`);
  }
});

// Hot Leads and Warm Back Up are near-mirrors — same stages, differing only on
// lead age — but their thresholds are worlds apart: 2/4 against 10/13. Swap the
// two ids and nothing errors. Every list still behaves correctly; the wrong list
// just answers to the wrong number, and ten thousand Warm Back Up leads inherit
// a 4-day sweep line that would empty the database into a pond in one night.
//
// The ids also key into observed.mjs, where Battr's own counts live, so a
// transposition there silently changes which list we are being measured against.
// No behavioural test can catch either, which is why these pin the pairing
// everywhere it is written down.

check("list ids are unique", () => {
  const ids = lists.map((l) => l.id);
  assert.equal(new Set(ids).size, ids.length, `duplicate list id in lists.mjs: ${ids.join(", ")}`);
});

check("1144 is Hot Leads and 1104 is Warm Back Up, not the other way round", () => {
  assert.match(listById(1144).name, /Hot Leads/);
  assert.match(listById(1104).name, /Warm Back Up/);
});

check("each id carries the rules that belong to that list, not just the label", () => {
  // The label could be right while the rules are transposed, which is the case
  // a name check alone would wave through.
  const age = (list) => list.list_filters.groups[0].find((c) => c.field === "crm_created_at");
  assert.equal(age(listById(1144)).operator, "<", "1144 must be the new-lead side");
  assert.equal(age(listById(1104)).operator, ">", "1104 must be the aged side");

  const atRiskDays = (list) => list.at_risk_filters.groups[0][0].value;
  assert.equal(atRiskDays(listById(1144)), 2, "Hot Leads warns at 2 days");
  assert.equal(atRiskDays(listById(1104)), rules.profile === "extended" ? 5 : 10, "Warm Back Up warns at 10 days (Battr's; 5 in the extended profile)");
});

check("observed.mjs agrees with lists.mjs about which id is which", () => {
  for (const [id, row] of Object.entries(SOURCE_COUNTS.byList)) {
    const list = listById(Number(id));
    assert.ok(list, `SOURCE_COUNTS names list ${id}, which lists.mjs does not define`);
    assert.ok(
      list.name.includes(row.name) || row.name.includes(list.name.replace(/^[^\w]+\s*/, "")),
      `list ${id} is "${list.name}" in lists.mjs but "${row.name}" in SOURCE_COUNTS`
    );
  }
  for (const row of observedLists.filter((l) => l.listId)) {
    const list = listById(row.listId);
    assert.ok(list, `observed.mjs names list ${row.listId}, which lists.mjs does not define`);
    assert.equal(list.name, row.name, `list ${row.listId} is named differently in lists.mjs and observed.mjs`);
  }
});

check("the record counts corroborate the pairing", () => {
  // Independent of the names: Warm Back Up held 10,783 of the 12,064 pool and
  // Hot Leads 19. If those ever swap, the ids have been transposed somewhere
  // upstream of both files.
  const warm = SOURCE_COUNTS.byList[1104];
  const hot = SOURCE_COUNTS.byList[1144];
  assert.ok(warm.records > hot.records * 100, "Warm Back Up must dwarf Hot Leads — it is the whole aged database");
});

check("the undo brake has a door, and it is not gated on BATTR_LIVE", () => {
  // `--undo=<run-id>` existed and was printed at the bottom of every report,
  // but it was not a task in the workflow: the only way to reach it was a
  // laptop, a clone of this repo and a copy of the FUB key. That is not an
  // emergency brake. It is reached on the worst morning anyone will have with
  // this system, so it needs a route out of the dropdown.
  const wf = readFileSync(join(ROOT, ".github", "workflows", "battr-audit.yml"), "utf8");
  assert.match(wf, /^\s+- "undo"$/m, "undo must be a choice in the task dropdown");
  assert.match(wf, /undo_run_id:/, "and it needs somewhere to type the run id");
  assert.match(wf, /\|census\|test-email\|undo\)/, "the task guard must accept it, or the run is red before it starts");
  assert.match(wf, /name: Undo a run/, "and there must be a step that actually runs it");

  // Reversing a sweep undoes a write that already happened. Gating that behind
  // BATTR_LIVE is backwards: switch the system off after a bad night and the
  // undo goes off with it.
  const step = wf.slice(wf.indexOf("name: Undo a run"), wf.indexOf("name: Commit the audit trail"));
  assert.ok(!step.includes("BATTR_LIVE"), "the undo step must not depend on BATTR_LIVE");

  const src = readFileSync(join(ROOT, "scripts", "battr-audit.mjs"), "utf8");
  assert.match(
    src,
    /const fub = new FubClient\(apiKey, \{ dry: false, log \}\);/,
    "undo must build its own writing client, not inherit the caller's dry one"
  );
});

check("undo refuses a dry run's log rather than inventing a reassignment", () => {
  // The sharpest edge in the whole engine. A dry run records the sweeps it
  // WOULD have made — that is what makes a shadow run worth reading — but those
  // leads never moved. Reversing them would assign live leads to owners they
  // were never taken from, and the undo would be the first thing all night to
  // actually touch the CRM.
  const src = readFileSync(join(ROOT, "scripts", "battr-audit.mjs"), "utf8");
  const fn = src.slice(src.indexOf("async function undo("), src.indexOf("// ---", src.indexOf("async function undo(")));

  assert.match(fn, /if \(entry\.dry\)/, "undo must check whether the run it is reversing was dry");
  assert.ok(
    fn.indexOf("if (entry.dry)") < fn.indexOf("new FubClient"),
    "the refusal must come BEFORE a writing client exists"
  );
  assert.match(fn, /Refusing\./);

  // And the sweep log has to carry the flag, or the check above reads undefined
  // and every run looks live.
  assert.match(src, /const sweepLog = \{ runId, timestamp: [^}]*dry, sweeps: \[\] \}/, "the log must record dry");

  // A partial undo leaves the database half-reversed; that is an error exit,
  // not a line in a log nobody scrolls back through.
  assert.match(fn, /could not be restored and are still in the pond/);
  assert.ok(fn.includes("throw new Error(`${failed.length}"), "a partial undo must throw, naming the leads left behind");
});

check("every sweeping list carries the warn-first interlock in its own rule", () => {
  // Read off Battr's rule screens 3 Sep 2026 and applied 16 Sep: each member
  // list's Neglected tier is `Last Communication > N AND At Risk Notified Is
  // Not Empty`. Ours had only the first half.
  //
  // This is also the proof that the correction NARROWED rather than widened.
  // Adding a condition to a conjunction can only ever remove leads from the
  // tier, so no lead became newly sweepable — and the interlock is now enforced
  // in two independent places, the rule and the sweep loop, so losing either
  // one still leaves a lead protected.
  const configured = lists.find((l) => l.audit_type === "combined_contact_lists");
  const { ids, resolved } = memberListsOf(configured);
  assert.ok(ids.length >= 6, "the combined list must still have its member lists");
  const runtimeResolved = memberListsOf(combinedWithMembers(configured, extraMemberIds(rules, true))).resolved;

  for (const list of [...resolved, ...runtimeResolved.filter((l) => !ids.includes(l.id))]) {
    const groups = list.neglected_filters?.groups ?? [];
    // A nudge-only list (Submitting Offers, 1164) has NO neglected tier on purpose:
    // it can never be swept, so there is no sweep to interlock.
    if (list.id === 1164) {
      assert.equal(groups.length, 0, `${list.name} must stay nudge-only`);
      continue;
    }
    assert.ok(groups.length > 0, `${list.name} has no neglected tier`);
    for (const group of groups) {
      assert.ok(
        group.some((c) => c.field.endsWith("customBattrAtRiskSince") && c.operator === "!=" && c.value === null),
        `${list.name}: a neglected group with no "At Risk Since is not empty" condition would sweep an unwarned lead`
      );
    }
  }
});

check("every operator used by a real list is one the evaluator implements", () => {
  // A typo'd operator throws at evaluation time, deep inside a run. Catch it here.
  const operators = new Set();
  for (const list of lists) {
    for (const key of ["list_filters", "at_risk_filters", "neglected_filters"]) {
      for (const group of list[key]?.groups ?? []) {
        for (const condition of group) operators.add(condition.operator);
      }
    }
  }
  assert.ok(operators.size > 0);
  for (const operator of operators) {
    assert.doesNotThrow(
      () => evaluateCondition({ field: "stage_name", operator, value: ["x"], value_data_type: "text" }, { stage_name: "y" }),
      `operator "${operator}" is used by a list but the evaluator rejects it`
    );
  }
});

check("a client under contract is protected twice over", () => {
  // Current & Upcoming Clients is the list it would be worst to get wrong. Two
  // independent guarantees, so no single change can put a live client in a pond.
  const list = listById(1149);
  assert.equal(list.report_only, true, "guarantee 1: the list cannot act");

  const { ids } = memberListsOf(lists.find((l) => l.audit_type === "combined_contact_lists"));
  assert.ok(!ids.includes(1149), "guarantee 1b: and it does not feed the list that can");

  for (const stage of ["Active Client", "Under Contract", "Pending"]) {
    assert.ok(
      rules.protectedStages.some((s) => s.toLowerCase() === stage.toLowerCase()),
      `guarantee 2: "${stage}" must also be excluded by stage, independently of any list`
    );
  }
});

// FUB returns timeframeId, not timeframe. These fix the mapping in place so a
// renumbering or a typo cannot quietly re-empty the four nurture lists.
const TIMEFRAME_BANDS = [
  { id: 1, band: "months0to3", list: 1106, name: "Weekly Nurture" },
  { id: 2, band: "months3to6", list: 1107, name: "Bi-Weekly Nurture" },
  { id: 3, band: "months6to12", list: 1108, name: "Monthly Nurture" },
  { id: 4, band: "months12plus", list: 1109, name: "Quarterly Nurture" },
];

check("the timeframe map matches what FUB actually returned", () => {
  // Two copies exist on purpose: FUB_FIELDS.timeframes is the transcript of the
  // run, TIMEFRAME_IDS is what the engine acts on. Editing the second without
  // the first is how a mapping drifts away from the thing it was read from.
  assert.deepEqual(
    Object.fromEntries(Object.entries(TIMEFRAME_IDS).map(([k, v]) => [String(k), v])),
    Object.fromEntries(Object.entries(FUB_FIELDS.timeframes).map(([k, v]) => [String(k), v])),
    "TIMEFRAME_IDS must equal GET /v1/timeframes as recorded on 12 Sep 2026"
  );
});

check("the fields FUB does not return are the ones we work around", () => {
  // `timeframe` absent is the whole population gap, and the fix is to resolve
  // the id instead. If a later run finds the name present, this is the check
  // that should be revisited rather than the resolution being left as dead code.
  assert.ok(FUB_FIELDS.absent.includes("timeframe"), "the name is not sent; the id is what we read");
  assert.ok(FUB_FIELDS.absent.includes("groupIds"), "the owner-group exclusion cannot fire on this account");
  assert.ok(
    rules.exemptAgents.length > 0,
    "with no group ids, exempting agents by name is the only thing standing in for group 52555"
  );

  // Email rows still have no direction field. The sweep does not read them to spare a lead.
  assert.equal(FUB_FIELDS.emailDirection.directional, 0);
  const parity = readFileSync(join(ROOT, "docs", "battr-parity.md"), "utf8");
  assert.match(parity, /reprieve/i, "the parity note has to record that the email sweep hold was removed");
});

check("every timeframe id FUB returns maps onto the band its list matches on", () => {
  for (const { id, band } of TIMEFRAME_BANDS) {
    const name = TIMEFRAME_IDS[id];
    assert.ok(name, `id ${id} must resolve to a name`);
    assert.ok(
      TIMEFRAMES[band].includes(name),
      `TIMEFRAME_IDS[${id}] = "${name}" is not in TIMEFRAMES.${band} — the list would match nobody`
    );
  }
  // "No Plans" is in FUB's table and deliberately matches no band.
  assert.equal(TIMEFRAME_IDS[5], "No Plans");
  for (const key of Object.keys(TIMEFRAMES)) {
    assert.ok(!TIMEFRAMES[key].includes("No Plans"), `"No Plans" must not fall into ${key}`);
  }
});

for (const { id, list, name } of TIMEFRAME_BANDS) {
  check(`a nurture lead with timeframeId ${id} lands in ${name}`, () => {
    const c = normalizeContact(
      { id: 700 + id, stage: "Nurture", created: daysAgo(400), timeframeId: id, assignedUserId: 5, tags: [] },
      { lastOutbound: 0, lastInbound: 0 }
    );
    assert.equal(c.timeframeUnresolved, false, "the id must resolve");
    assert.equal(evaluateSet(listById(list).list_filters, c), true, `${name} must select it`);

    // And it must NOT also land in CLEAN UP, which selects on a blank timeframe.
    assert.equal(
      evaluateSet(listById(1145).list_filters, c),
      false,
      "a lead with a readable timeframe is not a no-timeframe lead"
    );
  });
}

check('timeframeId 5 ("No Plans") is audited by nothing, in ours as in Battr', () => {
  const c = normalizeContact(
    { id: 705, stage: "Nurture", created: daysAgo(400), timeframeId: 5, assignedUserId: 5, tags: [] },
    { lastOutbound: 0, lastInbound: 0 }
  );
  for (const { list, name } of TIMEFRAME_BANDS) {
    assert.equal(evaluateSet(listById(list).list_filters, c), false, `${name} must not claim it`);
  }
  assert.equal(evaluateSet(listById(1145).list_filters, c), false, "it has a timeframe, so it is not CLEAN UP either");
  assert.equal(evaluateSet(listById(1163).list_filters, c), false, "No Plans is not blank Nurture");
  assert.equal(evaluateSet(listById(1165).list_filters, { ...c, stage_name: "Spoke with Customer" }), false, "No Plans is not blank Spoke");
});

check("a blank timeframe still falls to CLEAN UP, which never sweeps", () => {
  const c = normalizeContact(
    { id: 706, stage: "Nurture", created: daysAgo(400), assignedUserId: 5, tags: [] },
    { lastOutbound: 0, lastInbound: 0 }
  );
  assert.equal(c.timeframeUnresolved, true);
  assert.equal(evaluateSet(listById(1145).list_filters, c), true);
  assert.equal(listById(1145).report_only, true, "and it cannot act");
});

check("an id FUB adds later is reported, never guessed into a band", () => {
  // The failure to avoid is a new band silently inheriting some other band's
  // cadence. An unmapped id resolves to nothing and raises a flag instead.
  const c = normalizeContact(
    { id: 707, stage: "Nurture", created: daysAgo(400), timeframeId: 99, assignedUserId: 5, tags: [] },
    { lastOutbound: 0, lastInbound: 0 }
  );
  assert.equal(c.timeframeIdUnknown, true, "an unknown id must be flagged");
  // Unset, not guessed. (`first()` yields undefined when nothing matches; the
  // evaluator treats that and null alike, which the CLEAN UP case above proves.)
  const resolved = c.custom_fields.fub.system_timeframe;
  assert.ok(resolved === null || resolved === undefined, `must not be invented, got ${JSON.stringify(resolved)}`);
  for (const band of Object.values(TIMEFRAMES)) {
    assert.ok(!band.includes(resolved), "an unmapped id must not resolve to any band name");
  }
  for (const { list, name } of TIMEFRAME_BANDS) {
    assert.equal(evaluateSet(listById(list).list_filters, c), false, `${name} must not claim an unmapped id`);
  }

  // A known id is not flagged, and neither is a lead with no id at all.
  const known = normalizeContact({ id: 708, stage: "Nurture", timeframeId: 2, tags: [] }, { lastOutbound: 0 });
  assert.equal(known.timeframeIdUnknown, false);
  const none = normalizeContact({ id: 709, stage: "Nurture", tags: [] }, { lastOutbound: 0 });
  assert.equal(none.timeframeIdUnknown, false, "absent is a data gap, not an unknown id");
});

check("the day filter plus the three-day spread explain every observed night", () => {
  // Measured on 11 Sep: three leads flagged 9/8 swept 9/11, exactly three days
  // apart. Five of the six member lists carry a +3 gap; Hot Leads carries +2.
  // If anyone widens a spread, this fails and says which list.
  // The day counts live in the filter DSL, so read them back out of it rather
  // than trusting a second copy that could drift.
  const dayCount = (set, label) => {
    const conds = (set?.groups ?? []).flat().filter((c) => c.transform?.type === "days_since");
    const comm = conds.find((c) => c.field.endsWith("system_lastCommunication"));
    assert.ok(comm, `${label}: no days-since-last-communication condition to read`);
    return comm.value;
  };
  const spreads = memberListsOf(lists.find((l) => l.audit_type === "combined_contact_lists"))
    .ids.filter((id) => !(id >= 1160 && id <= 1165)) // ours, no Battr night to reconcile
    .map((id) => {
      const l = listById(id);
      return {
        id,
        name: l.name,
        gap: dayCount(l.neglected_filters, `${l.name} neglected`) - dayCount(l.at_risk_filters, `${l.name} at risk`),
      };
    });
  for (const { id, name, gap } of spreads) {
    // Our live-pipeline lists (1160-1162) are deliberately wide: a quiet week nudges,
    // a quiet month sweeps. They have no Battr night to reconcile against.
    if (id >= 1160 && id <= 1165) continue;
    const expected = id === 1144 ? 2 : 3;
    assert.equal(gap, expected, `${name}: Battr's observed spread is ${expected} days, not ${gap}`);
  }

  // And the spread interacts with the sweep day filter to pile leads onto
  // Tuesday: flagged Wed/Thu/Fri all come due Sat/Sun/Mon, none a sweep day.
  const tz = rules.timezone;
  const dueDates = ["2026-09-12", "2026-09-13", "2026-09-14"]; // Sat, Sun, Mon
  for (const day of dueDates) {
    assert.equal(
      isDayAllowed(rules.sweepDayFilter, new Date(`${day}T19:00:00-07:00`), tz),
      false,
      `${day} must not be a sweep day — this is why Tuesday carried 45`
    );
  }
  assert.equal(
    isDayAllowed(rules.sweepDayFilter, new Date("2026-09-15T19:00:00-07:00"), tz),
    true,
    "and Tuesday must be, or the backlog never clears"
  );
});

/**
 * Every night we have transcribed, in one place.
 *
 * The churn check indexes over this rather than over the seven nights with a
 * full export, because a night has to be IN the index to declare itself an
 * exception — and 24 Sep, the one night that needed to, was not.
 */
const allNights = [SEP_8, SEP_10, SEP_11, SEP_12, SEP_13, SEP_15, SEP_16, SEP_17, SEP_18, SEP_20, SEP_22, SEP_24];

check("a discontinuity has to carry its own evidence", () => {
  // `unexplainedDiscontinuity` switches off the churn bound for a night, so it
  // is exactly the flag someone reaches for to make a failing test pass. It
  // therefore has to cost something: the size of the drop and what it dropped
  // from, recorded on the night itself.
  //
  // 24 Sep is the first to use it. Battr's audit list went 766 to 430 in one
  // night after eight nights inside two percent, while ours moved 799 to 803.
  const flagged = allNights.filter((n) => n.unexplainedDiscontinuity);
  for (const night of flagged) {
    assert.equal(typeof night.populationDropPct, "number", `${night.date} must record how far it moved`);
    assert.equal(typeof night.populationDropFrom, "number", `${night.date} must record what it moved from`);
    assert.ok(Math.abs(night.populationDropPct) > 10, `${night.date}: the exemption is for real breaks, not noise`);
  }

  // And it must stay rare. A bound that half the nights are exempt from is not
  // a bound.
  assert.ok(flagged.length <= 2, `${flagged.length} nights are exempt — the churn check is being worn away`);
});

check("every observed night reconciles with the self-draining population", () => {
  // Derived, not a literal: adding a night's export without adding it to the
  // timeline (or the reverse) fails here instead of needing a number bumped.
  const fullNights = [SEP_8, SEP_10, SEP_11, SEP_12, SEP_13, SEP_15, SEP_16];
  // Indexed over EVERY recorded night, not just the seven with a full export.
  // The churn skip below consults this, and a night that is missing from it
  // cannot declare its own discontinuity — which is how 24 Sep first failed.
  const byDate = Object.fromEntries(allNights.map((n) => [n.date, n]));
  for (const night of fullNights) {
    assert.ok(
      TIMELINE.some((t) => t.date === night.date),
      `${night.date} has a full record but is missing from TIMELINE`
    );
  }
  assert.ok(TIMELINE.length >= fullNights.length, "the timeline cannot be shorter than the nights recorded");

  for (const night of TIMELINE) {
    const full = byDate[night.date];
    if (!full) continue;
    assert.equal(night.total, full.total, `${night.date}: timeline disagrees with the record`);
    assert.equal(night.at_risk, full.at_risk, `${night.date}: at-risk disagrees`);
  }

  // A swept lead enters a pond, every member list requires notInAPond, so it
  // leaves the audit list the same night. The list shrinks by its own sweeps
  // and regrows by arrivals — it is never a backlog that only accumulates.
  //
  // Sweeps are not the ONLY exit, though, and assuming they were is what this
  // check originally got wrong: 11 Sep closed at 861 with 3 swept, and 12 Sep
  // opened at 856, two below what sweeps alone explain. Leads also leave by
  // changing stage, being moved to a pond by hand, or being trashed. So the
  // invariant is not "never shrinks faster than it sweeps" — it is that the
  // unexplained churn stays small. A model error large enough to matter (a
  // list that halves overnight, a membership rule that stops matching) blows
  // through this; ordinary CRM housekeeping does not.
  // Only ADJACENT nights can be checked this way. Between 2 Sep and 8 Sep there
  // are five unobserved runs whose sweeps are not in this table, so the
  // arithmetic has nothing to say about that pair — checking it anyway would
  // need a tolerance so wide it asserted nothing.
  const CHURN_TOLERANCE = 0.02;
  let pairsChecked = 0;
  for (let i = 1; i < TIMELINE.length; i++) {
    const prev = TIMELINE[i - 1];
    const cur = TIMELINE[i];
    const gapDays = Math.round((new Date(cur.date) - new Date(prev.date)) / DAY_MS);
    if (gapDays !== 1) continue;
    // A night somebody moved leads in bulk has an explanation the arithmetic
    // cannot see. Skipping it by name keeps the bound tight for every other
    // night; widening the tolerance to absorb it would not.
    const exempt = (d) => byDate[d]?.bulkMoveObserved || byDate[d]?.unexplainedDiscontinuity;
    if (exempt(cur.date) || exempt(prev.date)) continue;

    pairsChecked++;
    const churn = Math.abs(cur.total - (prev.total - prev.neglected));
    assert.ok(
      churn <= prev.total * CHURN_TOLERANCE,
      `${cur.date}: ${churn} leads unaccounted for between ${prev.total} − ${prev.neglected} swept ` +
        `and ${cur.total} — beyond ${CHURN_TOLERANCE * 100}% that is a modelling error, not housekeeping`
    );
  }
  assert.ok(pairsChecked >= 2, "at least two consecutive-night pairs must actually be exercised");

  // The at-risk tier drains on the same three-day clock. Nothing carried into
  // 11 Sep is older than 9/9, and the 9/8 cohort left as neglected.
  assert.deepEqual(Object.keys(SEP_11.carriedAtRiskSince).sort(), ["2026-09-09", "2026-09-10"]);
  assert.deepEqual(Object.keys(SEP_11.sweptAtRiskSince), ["2026-09-08"]);
  const carried = Object.values(SEP_11.carriedAtRiskSince).reduce((a, b) => a + b, 0);
  assert.equal(carried, SEP_11.at_risk_already_flagged, "the dated rows must account for the count");
  assert.equal(
    SEP_11.at_risk_already_flagged + SEP_11.at_risk_new_notes,
    SEP_11.at_risk,
    "new notes plus carry-over is the at-risk total"
  );
});

check("the At Risk Since stamp survives a lead going compliant", () => {
  // Observed 13 Sep: a lead reads Previous Status "compliant", Status "At Risk",
  // At Risk Since 9/07, and Battr wrote no new note. Three behaviours in one row,
  // all of which our engine must match exactly.
  const src = readFileSync(join(ROOT, "scripts", "battr-audit.mjs"), "utf8");

  // 1. Idempotency keys on the stamp EXISTING, never on the previous status.
  assert.match(
    src,
    /const alreadyFlagged = fields\.atRiskSince \? Boolean\(lead\.contact\?\.custom_fields\?\.fub\?\.customBattrAtRiskSince\) : false;/,
    "already-flagged must be a presence test on the (current) stamp field"
  );

  // 2. The stamp is written only when absent, so a returning lead keeps its
  //    original date rather than being re-dated to today.
  const nudge = src.slice(src.indexOf("// 5a. nudge"), src.indexOf("// 5b"));
  assert.ok(nudge.includes("if (alreadyFlagged)"), "the nudge must short-circuit on the stamp");
  assert.ok(
    nudge.indexOf("if (alreadyFlagged)") < nudge.indexOf("[fields.atRiskSince]: today"),
    "the stamp must be written only after the already-flagged branch returns"
  );

  // 3. Nothing anywhere clears it. Battr does not, and a lead whose stamp was
  //    cleared would need a fresh three-day warn cycle before it could ever be
  //    swept — quietly more lenient than the product we are mirroring.
  // Only object-literal WRITES count. `person?.[fields.atRiskSince] : null` is a
  // ternary READ for the report and must not be mistaken for a clearing write,
  // which is why this matches `]:` with no space rather than anything looser.
  const writes = [...src.matchAll(/\[fields\.atRiskSince\]:\s*([A-Za-z0-9_."]+)/g)].map((m) => m[1]);
  assert.ok(writes.length > 0, "the stamp must be written somewhere, or the interlock never arms");
  for (const value of writes) {
    assert.equal(value, "today", `At Risk Since is assigned ${value} — nothing may clear or back-date it`);
  }

  assert.equal(SEP_13.stampSurvivedCompliance.previousStatus, "compliant");
  assert.equal(SEP_13.stampSurvivedCompliance.action, "already taken");
});

check("the sweep interlock is 'ever warned', not 'recently warned'", () => {
  // The consequence of the stamp being sticky, stated as a test because it is
  // the sharpest edge in the whole engine: a lead warned once in the past can
  // be swept the moment it next goes neglected, with no fresh warning. Battr
  // works this way, we mirror it, and the mirroring must not drift into
  // something more lenient by accident.
  const warm = listById(1104);
  const build = (quietDays, stampAgeDays) => {
    const c = normalizeContact(
      { id: 88, stage: "Lead", created: daysAgo(60), assignedUserId: 5, tags: [] },
      { lastOutbound: 0 }
    );
    c.custom_fields.fub.system_lastCommunication = daysAgo(quietDays);
    c.custom_fields.fub.customBattrAtRiskSince = stampAgeDays === null ? null : daysAgo(stampAgeDays);
    return c;
  };

  // Hot Leads is the list that carries the interlock in its own filter, so it
  // is the one that can prove a stale stamp still satisfies it.
  const hot = listById(1144);
  const hotLead = (quietDays, stampAgeDays) => {
    const c = normalizeContact(
      { id: 89, stage: "Lead", created: daysAgo(5), assignedUserId: 5, tags: [] },
      { lastOutbound: 0 }
    );
    c.custom_fields.fub.system_lastCommunication = daysAgo(quietDays);
    c.custom_fields.fub.customBattrAtRiskSince = stampAgeDays === null ? null : daysAgo(stampAgeDays);
    return c;
  };

  assert.equal(classifyForList(hotLead(6, null), hot, NOW), "at_risk", "no stamp: warned, never swept");
  assert.equal(classifyForList(hotLead(6, 1), hot, NOW), "neglected", "a fresh stamp arms the sweep");
  assert.equal(
    classifyForList(hotLead(6, 60), hot, NOW),
    "neglected",
    "and so does a stamp two months old — the interlock asks whether, not when"
  );

  // Warm Back Up reaches the same place through the engine rather than the
  // filter, so a stale stamp must not spare it either.
  assert.equal(classifyForList(build(14, 90), warm, NOW), "neglected");
});

check("a lead past the neglected line is neglected, sweep day or not", () => {
  // The 12 Sep correction, pinned. Saturday is not a sweep day, and the entire
  // cohort flagged on 9/9 still left the at-risk list that night. A lead leaves
  // at-risk by AGEING past the neglected threshold, not by being swept — the
  // sweep is an action taken on the neglected state, not the thing that
  // produces it. Conflating the two is what made the earlier note wrong.
  const warm = listById(1104); // 10 days to warn, 13 to sweep (Battr's; 5/8 in the extended profile)
  const wAt = rules.profile === "extended" ? 5 : 10;
  const wNg = rules.profile === "extended" ? 8 : 13;
  const build = (quietDays) => {
    const c = normalizeContact(
      { id: 42, stage: "Lead", created: daysAgo(60), assignedUserId: 5, tags: [] },
      { lastOutbound: 0 }
    );
    c.custom_fields.fub.system_lastCommunication = daysAgo(quietDays);
    c.custom_fields.fub.customBattrAtRiskSince = daysAgo(Math.max(1, quietDays - wAt));
    return c;
  };

  assert.equal(classifyForList(build(wAt + 1), warm, NOW), "at_risk", "inside the band");
  assert.equal(classifyForList(build(wNg + 1), warm, NOW), "neglected", "past the band — regardless of the calendar");

  // The two tiers are exclusive: nothing is ever both, so a lead that becomes
  // neglected necessarily stops being reported as at-risk that same night.
  for (const days of [wAt - 1, wAt + 1, wNg + 1, 40]) {
    const status = classifyForList(build(days), warm, NOW);
    assert.ok(["compliant", "at_risk", "neglected"].includes(status), `${days}d produced ${status}`);
  }

  // And the day filter governs the ACTION only. Saturday sweeps nothing…
  const tz = rules.timezone;
  assert.equal(isDayAllowed(rules.sweepDayFilter, new Date("2026-09-12T19:00:00-07:00"), tz), false);
  // …while the nudge runs every day, which is why one email arrived and not two.
  assert.equal(isDayAllowed(rules.nudgeDayFilter, new Date("2026-09-12T19:00:00-07:00"), tz), true);
  assert.equal(SEP_12.neglected_email_sent, false, "the absent email is the confirmation");
});

check("Battr's exclusion counters are action-time, on every night observed", () => {
  // Both read zero even on a night when the combined list held 903 of a 12,000
  // pool. They cannot be counting selection, which is why we do that work in
  // the list filters rather than as a post-hoc subtraction.
  for (const night of [SEP_8, SEP_10, SEP_11, SEP_12, SEP_13, SEP_15, SEP_16]) {
    assert.equal(night.excluded_lead_bucket, 0, `${night.date}: bucket counter`);
    assert.equal(night.excluded_agent_group, 0, `${night.date}: agent-group counter`);
  }
});

console.log("\nUnit — the running comparison with Battr");

check("a list name with a comma or a quote cannot corrupt the file", () => {
  // This file has to be editable six months from now by a person with a
  // spreadsheet and no tooling. One unquoted comma in a list name shifts every
  // column after it and the drift table starts lying quietly.
  const path = join(SCRATCH_LOGS, `cmp-${Date.now()}.csv`);
  const rows = [
    { date: "2026-09-16", source: "ours", listId: 1, listName: 'Sphere, Past Clients & "VIP"', total: 10, compliant: 5, at_risk: 2, neglected: 3 },
  ];
  appendComparisons(path, rows);
  const back = readComparisons(path);
  assert.equal(back.length, 1);
  assert.equal(back[0].listName, 'Sphere, Past Clients & "VIP"', "the name must survive a round trip intact");
  assert.equal(back[0].total, 10);
  assert.equal(back[0].neglected, 3);
});

check("the header is written once, and appending never duplicates it", () => {
  const path = join(SCRATCH_LOGS, `cmp2-${Date.now()}.csv`);
  const row = (date) => ({ date, source: "ours", listId: 7, listName: "X", total: 1, compliant: 1, at_risk: 0, neglected: 0 });
  appendComparisons(path, [row("2026-09-16")]);
  appendComparisons(path, [row("2026-09-17")]);
  const text = readFileSync(path, "utf8");
  assert.equal(text.split("\n").filter((l) => l.startsWith("date,")).length, 1, "exactly one header");
  assert.equal(readComparisons(path).length, 2, "and both nights are kept — the file is append-only");
});

check("drift compares our latest against Battr's latest, worst first", () => {
  // Battr's rows are transcribed by hand and will usually lag ours. Comparing
  // same-date-only would leave the table empty on every night nobody typed one
  // in, which is most nights.
  const rows = [
    { date: "2026-09-10", source: "battr", listId: 1, listName: "Close", total: 100, compliant: 0, at_risk: 0, neglected: 0 },
    { date: "2026-09-16", source: "ours", listId: 1, listName: "Close", total: 105, compliant: 0, at_risk: 0, neglected: 0 },
    { date: "2026-09-10", source: "battr", listId: 2, listName: "Miles off", total: 100, compliant: 0, at_risk: 0, neglected: 0 },
    { date: "2026-09-16", source: "ours", listId: 2, listName: "Miles off", total: 300, compliant: 0, at_risk: 0, neglected: 0 },
    // No Battr row at all — excluded rather than shown as infinite drift.
    { date: "2026-09-16", source: "ours", listId: 3, listName: "Untranscribed", total: 50, compliant: 0, at_risk: 0, neglected: 0 },
  ];
  const d = drift(rows);
  assert.equal(d.length, 2, "a list with no Battr row is not a 100% drift, it is unknown");
  assert.equal(d[0].listId, 2, "worst drift first");
  assert.equal(Math.round(d[0].driftPct), 200);
  assert.equal(Math.round(d[1].driftPct), 5);
  assert.equal(d[0].battrDate, "2026-09-10", "the staleness of Battr's row has to be visible");
});

check("the engine records its own rows and never Battr's", () => {
  // An engine that writes Battr's side of the comparison is comparing itself
  // to itself. Every "battr" row in that file was read off Battr's screen by a
  // person.
  const src = readFileSync(join(ROOT, "scripts", "battr-audit.mjs"), "utf8");
  const block = src.slice(src.indexOf("const comparisonRows"), src.indexOf("appendComparisons(COMPARISON_PATH"));
  assert.ok(block.includes('source: "ours"'), "the engine writes its own rows");
  assert.ok(!block.includes('source: "battr"'), "and must never write Battr's");
});

check("an exclusion that protects nobody says so in the report, not just the log", () => {
  // rules.excludeOwnerGroupIds is [52555] — "Battr Paused" in the live Battr
  // config — and inspect-fub-fields confirmed FUB returns neither
  // assignedUserGroupIds nor groupIds, so the condition is true for everyone
  // and excludes nobody.
  //
  // The rule not working is not the problem. The problem is that it READS as
  // though it does: someone puts an agent in the Battr Paused group, reasonably
  // expects their leads to stop being swept, and gets no signal otherwise. A
  // warning on stderr, in a CI log nobody opens, is not that signal.
  const src = readFileSync(join(ROOT, "scripts", "battr-audit.mjs"), "utf8");
  assert.match(src, /AN EXCLUSION IN THIS CONFIG PROTECTS NOBODY/, "it must appear in the report body");

  // Above the counts, not buried under them — otherwise it is read after the
  // decision rather than before it.
  assert.ok(
    src.indexOf("AN EXCLUSION IN THIS CONFIG PROTECTS NOBODY") < src.indexOf('lines.push("## Summary")'),
    "the block must come before the Summary section"
  );

  // And it must name the exemption that DOES work, or it is a complaint rather
  // than an instruction.
  const block = src.slice(src.indexOf("AN EXCLUSION IN THIS CONFIG"), src.indexOf('lines.push("## Summary")'));
  assert.match(block, /rules\.exemptAgents/, "it must point at the mechanism that works");
  assert.match(block, /will not protect their leads/);

  // The rule itself stays in place: it documents what the live Battr config
  // does, and deleting it would erase the only record of why we know this.
  assert.ok(rules.excludeOwnerGroupIds.length > 0, "the rule is kept as documentation, not deleted");
  assert.ok(rules.exemptAgents.length > 0, "and something must actually be protecting someone");
});

check("the person read asks for custom fields, or the interlock reads null forever", () => {
  // Follow Up Boss returns a DEFAULT field set from /v1/people and custom
  // fields are not in it. Without `fields: allFields` the At Risk Since stamp
  // is absent from every record — not because no lead has it, but because we
  // never asked. That produced "0 neglected" on 16 Sep, which looked healthier
  // than the 392 it replaced.
  const src = readFileSync(join(ROOT, "scripts", "battr", "fub.mjs"), "utf8");
  const fn = src.slice(src.indexOf("people({ smartListId }"), src.indexOf("activity(sinceIso)"));
  assert.match(fn, /fields: "allFields"/, "the people read must request custom fields");

  // Naming the fields we use instead would drop whatever someone forgets to
  // add — the same failure one field further along.
  assert.ok(!/fields: \[/.test(fn), "an explicit field list is how this breaks again");
});

check("a website visit is a website visit, not any activity", () => {
  // The fallback to lastActivity made "visited the site in the last 10 days"
  // mean "did anything at all in the last 10 days". Active Leads came back
  // 8,083 against Battr's 131 — a sixty-fold overcount from one plausible
  // fallback. A lead with activity but no visit must not be in the list.
  const withActivityOnly = normalizeContact(
    { id: 601, stage: "Lead", created: daysAgo(400), lastActivity: daysAgo(1), assignedUserId: 5, tags: [] },
    { lastOutbound: 0 }
  );
  // `first()` yields undefined when nothing matches; the evaluator treats that
  // and null alike, which the list check below is the real proof of.
  assert.ok(withActivityOnly.last_website_visit == null, "activity is not a visit");
  assert.equal(
    // NOW, explicitly: this list has a days-since condition in its MEMBERSHIP
    // filter, and evaluateSet falls back to the real clock while the fixture is
    // built from the tests' frozen instant. That mismatch is what made the
    // end-to-end suite rot a day at a time back in September.
    evaluateSet(listById(1105).list_filters, withActivityOnly, NOW),
    false,
    "Active Leads must not claim a lead that never visited the site"
  );

  // And a real visit still selects.
  const visited = normalizeContact(
    { id: 602, stage: "Lead", created: daysAgo(400), lastVisit: daysAgo(2), assignedUserId: 5, tags: [] },
    { lastOutbound: 0 }
  );
  assert.equal(evaluateSet(listById(1105).list_filters, visited, NOW), true);
});

check("an unreadable interlock stamp is loud, not a quiet zero", () => {
  // Putting the interlock into the rules (16 Sep) changed what a null stamp
  // costs. Before, it only skipped the sweep loop's second check. Now it makes
  // the neglected tier unreachable for every lead in every member list — so a
  // wrong field name would produce "0 neglected" and read as the best night the
  // system has ever had. This is the exact failure shape this project keeps
  // hitting, so it gets a guard rather than a comment.
  const src = readFileSync(join(ROOT, "scripts", "battr-audit.mjs"), "utf8");
  assert.match(src, /const stamped = contacts\.filter\(\(c\) => c\.custom_fields\.fub\.customBattrAtRiskSince\)\.length;/);
  assert.match(src, /the warn-first interlock ./, "the warning has to name the interlock");
  assert.match(src, /a read failure, not a clean database/, "and say which of the two a zero means");

  // Proof the exposure is real: a lead past the neglected line with no stamp is
  // NOT neglected on any member list. That is correct behaviour and exactly why
  // the diagnostic is needed.
  const { resolved } = memberListsOf(lists.find((l) => l.audit_type === "combined_contact_lists"));
  const unstamped = normalizeContact(
    { id: 77, stage: "Attempted Contact", created: daysAgo(400), assignedUserId: 5, tags: [] },
    { lastOutbound: 0 }
  );
  unstamped.custom_fields.fub.system_lastCommunication = daysAgo(400);
  unstamped.custom_fields.fub.customBattrAtRiskSince = null;
  for (const list of resolved) {
    assert.notEqual(
      classifyForList(unstamped, list, NOW),
      "neglected",
      `${list.name}: an unstamped lead must not be neglected — which is why a database with no stamps sweeps nobody`
    );
  }
});

check("both inferred pond models are gone, not just annotated", () => {
  // Two models died here and both were mine. Overflow — Shark Tank until it
  // fills, then Money Time — refuted 15 Sep by a 19-sweep night that sent one
  // lead to Money Time well under the cap. Source — direct to Money Time,
  // portals to Shark Tank — refuted 22 Sep when Money Time took a Zillow
  // Preferred lead. Both were plausible readings of Battr's outcomes; neither
  // was the rule.
  //
  // Annotating a wrong model as wrong was the right call while the screen was
  // unread. Now that it has been read, the model has to be GONE, or the next
  // person finds two explanations and picks one.
  const src = readFileSync(join(ROOT, "scripts", "battr", "rules.mjs"), "utf8");
  assert.ok(!/overflowPond/.test(src), "the overflow pond setting must be removed, not deprecated");
  assert.match(src, /READ OFF BATTR'S RULE SCREEN/, "and the replacement must say where it came from");

  const engine = readFileSync(join(ROOT, "scripts", "battr-audit.mjs"), "utf8");
  assert.ok(!/usingOverflow/.test(engine), "and the engine must not still branch on it");
  assert.match(engine, /pondForSweep\(/, "routing goes through the one tested function");

  // The cap survives as a brake, but it may only HOLD a sweep, never redirect
  // it — redirecting was the overflow model. It holds inside the slot decision,
  // and that hold does not consume the nightly batch.
  assert.equal(rules.maxSweepsPerPond, 25, "unchanged — raising it widens what can be swept");
  assert.match(readFileSync(join(HERE, "caps.mjs"), "utf8"), /per-pond cap reached/, "the cap holds the lead back");

  // Every night on record still has to be explicable by the age rule, or the
  // screen has been misread.
  assert.equal(SEP_15.assignmentTargets.Pond["Money Time"], 1, "15 Sep sent one lead to Money Time");
  for (const night of [SEP_10, SEP_11]) {
    assert.deepEqual(Object.keys(night.assignmentTargets.Pond), ["Shark Tank"], `${night.date}`);
  }
});

check("every modelled list carries Battr's observed numbers to check itself against", () => {
  for (const list of reportOnlyLists()) {
    if (list.id === 1149) continue; // count not captured yet — recorded as such in observed.mjs
    assert.ok(list.observed?.total > 0, `${list.name} needs an observed baseline`);
  }
  const combined = lists.find((l) => l.audit_type === "combined_contact_lists");
  assert.equal(combined.observed.total, 866, "the reconciliation number");
});

check("the report-only lists are counted, not actioned", () => {
  const blank = normalizeContact(
    { id: 503, stage: "Nurture", created: daysAgo(400), assignedUserId: 5, assignedTo: "Some Agent", tags: [] },
    { lastOutbound: new Date(daysAgo(60)).getTime(), lastInbound: 0 }
  );
  const rows = runReportOnlyLists([blank], reportOnlyLists(), NOW);
  const cleanup = rows.find((r) => r.id === 1145);
  assert.equal(cleanup.neglected, 1);
  assert.equal(cleanup.observed.total, 4200, "Battr's number rides along for comparison");
});



// Every member list's graduated thresholds, checked at each boundary.
const NURTURE_CADENCE = [
  { list: 1106, name: "Weekly Nurture", timeframe: "0-3 months", atRisk: 10, neglected: 13 },
  { list: 1107, name: "Bi-Weekly Nurture", timeframe: "3-6 months", atRisk: 16, neglected: 19 },
  { list: 1108, name: "Monthly Nurture", timeframe: "6-12 months", atRisk: 33, neglected: 36 },
  { list: 1109, name: "Quarterly Nurture", timeframe: "12+ months", atRisk: 93, neglected: 96 },
];

for (const { list, name, timeframe, atRisk, neglected } of NURTURE_CADENCE) {
  check(`${name}: compliant below ${atRisk}d, at risk past it, neglected past ${neglected}d`, () => {
    // `warned` is the At Risk Notified stamp. Battr's Neglected tier on every
    // nurture list requires it, so a lead past the line that was never warned
    // stays at risk — the warn-first interlock, in the rule rather than only in
    // the sweep loop.
    const build = (quietDays, warned = true) => {
      const c = normalizeContact(
        { id: 3, stage: "Nurture", timeframe, created: daysAgo(200), assignedUserId: 5, tags: [] },
        { lastOutbound: 0 }
      );
      c.custom_fields.fub.system_lastCommunication = daysAgo(quietDays);
      c.custom_fields.fub.customBattrAtRiskSince = warned ? daysAgo(quietDays - atRisk) : null;
      return c;
    };
    assert.equal(classifyForList(build(atRisk - 1), listById(list), NOW), "compliant");
    assert.equal(classifyForList(build(atRisk + 1), listById(list), NOW), "at_risk");
    assert.equal(classifyForList(build(neglected + 1), listById(list), NOW), "neglected");
    assert.equal(
      classifyForList(build(neglected + 1, false), listById(list), NOW),
      "at_risk",
      "never warned: past the line but not yet neglected"
    );
  });
}

check("a nurture lead lands in exactly one cadence list, by timeframe", () => {
  const c = normalizeContact(
    { id: 4, stage: "Nurture", timeframe: "6-12 months", created: daysAgo(200), assignedUserId: 5, tags: [] },
    { lastOutbound: 0 }
  );
  c.custom_fields.fub.system_lastCommunication = daysAgo(40);
  const matched = NURTURE_CADENCE.filter(({ list }) => classifyForList(c, listById(list), NOW) !== null);
  assert.deepEqual(matched.map((m) => m.name), ["Monthly Nurture"]);
});

check("Warm Back Up picks up early-stage leads older than 10 days", () => {
  const warm = listById(1104);
  const build = (age, quiet, warned = true) => {
    const c = normalizeContact({ id: 5, stage: "Attempted Contact", created: daysAgo(age), assignedUserId: 5, tags: [] }, { lastOutbound: 0 });
    c.custom_fields.fub.system_lastCommunication = daysAgo(quiet);
    c.custom_fields.fub.customBattrAtRiskSince = warned ? daysAgo(1) : null;
    return c;
  };
  assert.equal(classifyForList(build(30, 14), warm, NOW), "neglected");
  assert.equal(classifyForList(build(30, 14, false), warm, NOW), "at_risk", "Warm Back Up carries the interlock too");
  assert.equal(classifyForList(build(30, rules.profile === "extended" ? 7 : 11), warm, NOW), "at_risk");
  assert.equal(classifyForList(build(5, 14), warm, NOW), null, "younger than 10 days belongs to Hot Leads");
});

check("Hot Leads and Warm Back Up partition early-stage leads at the 10-day line", () => {
  const build = (age) => normalizeContact({ id: 6, stage: "Lead", created: daysAgo(age), assignedUserId: 5, tags: [] }, { lastOutbound: 0 });
  const inHot = (c) => classifyForList(c, listById(1144), NOW) !== null;
  const inWarm = (c) => classifyForList(c, listById(1104), NOW) !== null;

  assert.ok(inHot(build(3)) && !inWarm(build(3)), "a 3-day-old lead is Hot only");
  assert.ok(!inHot(build(30)) && inWarm(build(30)), "a 30-day-old lead is Warm only");
});

check("neglected beats at_risk — evaluated first", () => {
  const contact = quietFor(30);
  contact.custom_fields.fub.customBattrAtRiskSince = "2026-08-01";
  assert.equal(classifyForList(contact, hotLeads, NOW), "neglected");
});

// ------------------------------------------------------------ combined lists

console.log("\nUnit — combined list");

const teamLeads = lists.find((l) => l.audit_type === "combined_contact_lists");

check("list-mode records carry the day count the notes print (no \"undefined days\")", () => {
  const contact = quietFor(10, { created: daysAgo(30), stageId: 2, lastVisit: daysAgo(1) });
  contact.last_communication_at = daysAgo(10); // contact.mjs sets this beside the custom field
  const { records } = runCombinedList([contact], teamLeads, NOW);
  assert.equal(records.length, 1);
  assert.equal(records[0].daysSinceTouch, 10);
  assert.ok(!/undefined/.test(rules.nudgeNote(records[0])), "nudge note");
  assert.ok(!/undefined/.test(rules.sweepNote({ ...records[0], pondName: "Shark Tank" })), "sweep note");
  assert.ok(!/undefined/.test(rules.nudgeNote({ source: "x" })), "nudge note without a count");
});

check("a contact matching two member lists appears once, worst status wins", () => {
  const contact = quietFor(10, { created: daysAgo(5), stageId: 2, lastVisit: daysAgo(1) });
  contact.custom_fields.fub.customBattrAtRiskSince = "2026-08-20";
  const { records } = runCombinedList([contact], teamLeads, NOW);
  assert.equal(records.length, 1, "deduped by contact");
  assert.equal(records[0].status, "neglected");
  assert.ok(records[0].source_list_ids.length >= 1);
});

check("the paused owner-group is excluded from the combined list", () => {
  const contact = quietFor(10, { created: daysAgo(5), groupIds: [52555] });
  const { records, excluded } = runCombinedList([contact], teamLeads, NOW);
  assert.equal(records.length, 0);
  assert.equal(excluded.length, 1);
});

check("the excluded lead bucket is dropped from the combined list", () => {
  const contact = quietFor(10, { created: daysAgo(5), leadBucketId: 82 });
  const { records } = runCombinedList([contact], teamLeads, NOW);
  assert.equal(records.length, 0);
});

check("every member list now has rule JSON — nothing is silently missing", () => {
  const { missingMemberLists } = runCombinedList([], teamLeads, NOW);
  assert.deepEqual(missingMemberLists, [], "an unresolved member list narrows the audited population");
});

// ---------------------------------------------------------------- day filters

console.log("\nUnit — action day filters");

// 2026-09-01 is a Tuesday; walk a full week from the preceding Sunday.
const dayAt = (iso) => new Date(`${iso}T19:00:00-07:00`);

check("sweeps run Tue-Fri only", () => {
  const allowed = {
    "2026-08-30": false, // Sunday
    "2026-08-31": false, // Monday
    "2026-09-01": true, // Tuesday
    "2026-09-02": true, // Wednesday
    "2026-09-03": true, // Thursday
    "2026-09-04": true, // Friday
    "2026-09-05": false, // Saturday
  };
  for (const [date, expected] of Object.entries(allowed)) {
    assert.equal(
      isDayAllowed("Weekdays Excluding Monday", dayAt(date)),
      expected,
      `${date} should be ${expected ? "allowed" : "blocked"}`
    );
  }
});

check("nudges run every day", () => {
  assert.equal(isDayAllowed("Every Day", dayAt("2026-08-31")), true);
  assert.equal(isDayAllowed("Every Day", dayAt("2026-09-05")), true);
});

check("an unknown day filter fails closed", () => {
  assert.equal(isDayAllowed("Whenever", dayAt("2026-09-01")), false);
});

// --------------------------------------------------------------- pagination

console.log("\nUnit — FUB pagination");

// FUB rejects offset paging past the first page with
// "Deep pagination disabled, use 'nextLink' url", so the client must follow the
// cursor it hands back. This serves two pages and fails any offset request the
// way FUB does.
await (async () => {
  const { FubClient } = await import("./fub.mjs");
  const seen = [];

  const pager = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    seen.push(url.pathname + url.search);

    if (url.searchParams.has("offset")) {
      res.writeHead(400, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ errorMessage: "Deep pagination disabled, use 'nextLink' url" }));
    }

    const page = url.searchParams.get("page");
    const body =
      page === "2"
        ? { people: [{ id: 3 }], _metadata: {} }
        : { people: [{ id: 1 }, { id: 2 }], _metadata: { nextLink: `http://127.0.0.1:${pager.address().port}/people?page=2` } };

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  });

  await new Promise((r) => pager.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${pager.address().port}`;

  try {
    const fub = new FubClient("k", { dry: true, log: () => {} });
    process.env.FUB_API_BASE = base;
    // Re-import with the base applied; the module reads it at load time.
    const { FubClient: Fresh } = await import(`./fub.mjs?base=${pager.address().port}`);
    const client = new Fresh("k", { dry: true, log: () => {} });
    void fub;

    const rows = await client.paginate("/people");

    check("every page is fetched by following nextLink", () => {
      assert.deepEqual(rows.map((r) => r.id), [1, 2, 3]);
    });

    check("no request uses an offset — FUB rejects those", () => {
      assert.ok(!seen.some((u) => u.includes("offset=")), `offset request made: ${seen.join(", ")}`);
    });

    await check("a collection that never exhausts throws rather than truncating", async () => {
      // A server that always returns a cursor used to stop silently at the page
      // cap, which reads downstream as a small database rather than a short read.
      const endless = createServer((req, res) => {
        const port = endless.address().port;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ people: [{ id: 1 }], _metadata: { nextLink: `http://127.0.0.1:${port}/people?p=x` } }));
      });
      await new Promise((r) => endless.listen(0, "127.0.0.1", r));
      try {
        process.env.FUB_API_BASE = `http://127.0.0.1:${endless.address().port}`;
        const { FubClient: Endless } = await import(`./fub.mjs?endless=${endless.address().port}`);
        await assert.rejects(
          () => new Endless("k", { dry: true, log: () => {} }).paginate("/people", {}, { max: 12000 }),
          /page cap|do not trust a truncated audit/
        );
      } finally {
        endless.close();
      }
    });

    check("the cursor is followed verbatim, not rebuilt", () => {
      assert.ok(seen.some((u) => u.includes("page=2")), `never followed the cursor: ${seen.join(", ")}`);
    });
  } finally {
    pager.close();
    delete process.env.FUB_API_BASE;
  }
})();

// ------------------------------------------------------------ lead sources

console.log("\nUnit — lead source buckets");

check("the Zillow family collapses into one bucket", () => {
  const family = ["Zillow", "Zillow.com", "Zillow Flex", "Zillow Preferred", "Zillow-Long Form", "zbuyer.com"];
  const buckets = new Set(family.map(bucketForSource));
  assert.equal(buckets.size, 1, "one bucket for every Zillow spelling");
  assert.equal([...buckets][0], 1);
});

check("source matching ignores case and surrounding whitespace", () => {
  assert.equal(bucketForSource("  zillow preferred  "), bucketForSource("Zillow Preferred"));
});

check("an unknown source is unmapped, not misfiled", () => {
  assert.equal(bucketForSource("Some New Portal"), null);
  assert.equal(bucketName(null), "Unmapped");
});

check("a bucket flagged excludeFromSweeps takes its sources out of the audit", () => {
  const excluded = leadBuckets.find((b) => b.excludeFromSweeps);
  assert.equal(excluded.id, 82, "82 is the id the live combined list excludes");
});

check("unmapped sources follow the stated policy", () => {
  assert.equal(isSourceAudited("Some New Portal"), unmappedPolicy === "include");
});

check("a new, unclassified source is protected by default", () => {
  assert.equal(unmappedPolicy, "exclude", "new sources must not enroll themselves in sweeping");
  assert.equal(isSourceAudited("Brand New Vendor 2027"), false);
});

check("relationship sources are protected", () => {
  for (const s of ["SOI", "Sphere", "Past Client", "Referral", "Import", "Imported"]) {
    assert.equal(isSourceAudited(s), false, `${s} must never be swept`);
  }
});

check("open-house capture is protected across every vendor", () => {
  for (const s of ["Open House", "Open House Signs", "Open House (Ylopo)", "Schneider Open House"]) {
    assert.equal(isSourceAudited(s), false, `${s} must never be swept`);
  }
});

check("signs and mailers are swept", () => {
  for (const s of ["Sign Calls/Mailers", "Listing Sign Call", "For Sale Signs", "Mailers", "Billboard"]) {
    assert.equal(isSourceAudited(s), true, `${s} should be in scope`);
  }
});

check("every Schneider source is protected, including ones not yet created", () => {
  for (const s of ["Schneider Ylopo", "Schneider zBuyer", "Schneider Lender", "Schneider Google LSA"]) {
    assert.equal(isSourceAudited(s), false, `${s} must never be swept`);
  }
  // A prefix rule, not a list, so a new variant is protected the day it appears.
  assert.equal(isSourceAudited("Schneider Some Vendor Invented Later"), false);
});

check("the Schneider prefix stops at a word boundary", () => {
  // "Schneiderman Leads" is a different source and must not inherit protection
  // just because it shares a prefix.
  assert.equal(bucketForSource("Schneiderman Leads"), null);
});

check("self-sourced prospecting is protected", () => {
  for (const src of ["FSBO", "Redx", "Mojo", "Mojo FSBO", "Expireds", "ileads-Purchase", "speculo_buyer"]) {
    assert.equal(isSourceAudited(src), false, `${src} was prospected by the agent, not bought`);
  }
});

check("inbound phone and the remaining vendors are swept", () => {
  // `my +plus leads` was in this list until 23 Sep, on our own reading of which
  // sources looked like lead flow. Battr's live configuration says it is
  // excluded, so it moved to the never-swept bucket and out of this check.
  // Our reading was the thing that was wrong, not Battr's.
  for (const src of ["my +plus leads", "Direct Call", "Inbound Call", "Sierra", "Revaluate", "LPT Rider"]) {
    assert.equal(isSourceAudited(src), true, `${src} should be in scope`);
  }
});

check("stray double spaces in a FUB source string still match", () => {
  // FUB really does store "CallAction  > Riders" with two spaces.
  assert.equal(bucketForSource("CallAction  > Riders"), bucketForSource("CallAction > Riders"));
  assert.equal(isSourceAudited("CallAction  > Riders"), true);
});

check("team-owned sources are swept, but an exempt agent still keeps them", () => {
  assert.equal(isSourceAudited("Mike Roland Direct Lead"), true, "the source itself is in scope");
  const owned = { owner_name: "Mike Roland" };
  assert.equal(isExemptAgent(owned.owner_name, rules), true, "the agent exemption overrides the source");
});

check("a mapped, non-excluded source is audited", () => {
  assert.equal(isSourceAudited("Zillow Preferred"), true);
});

check("the bucket is resolved onto the contact, so the exclusion can fire", () => {
  const c = normalizeContact({ id: 9, source: "Zillow Preferred", assignedUserId: 5, created: daysAgo(30) }, {});
  assert.equal(c.lead_bucket_id, 1, "null here would silently disable the combined list's bucket exclusion");
});

check("a bucket-82 lead is dropped from the combined list", () => {
  const c = normalizeContact(
    { id: 10, stage: "Lead", created: daysAgo(60), assignedUserId: 5, tags: [], leadBucketId: 82 },
    { lastOutbound: 0 }
  );
  c.custom_fields.fub.system_lastCommunication = daysAgo(40);
  assert.equal(runCombinedList([c], teamLeads, NOW).records.length, 0);
});

// ---------------------------------------------------------------- at bats

console.log("\nUnit — At Bats detection");

const owned = (id, ownerUserId, pondId = null) =>
  normalizeContact({ id, name: `Lead ${id}`, created: daysAgo(30), assignedUserId: ownerUserId, assignedPondId: pondId }, {});

/** An established database: one contact already known, so this is not a cold start. */
const baseline = (id = 99, ownerUserId = 11) => new Map([[id, { ownerUserId, pondId: null }]]);

check("a newly seen owned lead is a brand new lead", () => {
  // Against an EXISTING baseline. Passing an empty map here used to pass too,
  // which is precisely what let the first run mint 53,786 of these.
  const events = detectAtBats(baseline(), [owned(99, 11), owned(1, 11)], { now: NOW });
  assert.equal(events.length, 1);
  assert.equal(events[0].at_bat_type, "brand_new_lead");
  assert.equal(events[0].new_owner_id, 11);
  assert.equal(events[0].contact_id, 1, "only the lead that is actually new");
});

check("a newly seen lead sitting in a pond is not an at bat yet", () => {
  const events = detectAtBats(baseline(), [owned(99, 11), owned(1, null, 900)], { now: NOW });
  assert.equal(events.length, 0, "nobody has been given a chance yet");
});

check("A COLD START MINTS NOTHING — a database is a baseline, not a stampede", () => {
  // The first real run wrote 53,786 brand_new_lead rows stamped the same
  // instant, and credited one agent with 29,195 at bats at 100% retention.
  // A database that already exists is not a stream of leads arriving at once.
  const wholeDatabase = Array.from({ length: 500 }, (_, i) => owned(i + 1, 11 + (i % 3)));
  assert.equal(detectAtBats(new Map(), wholeDatabase, { now: NOW }).length, 0);
  assert.equal(detectAtBats(null, wholeDatabase, { now: NOW }).length, 0, "a missing file reads the same as an empty one");
});

check("and the guard stands down once a baseline exists", () => {
  // It must not suppress real history forever — one known contact is enough for
  // the next run to detect genuine changes normally.
  const events = detectAtBats(baseline(99, 11), [owned(99, 12)], { now: NOW });
  assert.equal(events.length, 1, "a real owner change is still an at bat");
  assert.equal(events[0].at_bat_type, "other_transfer");
});

check("pond to owner is a pond claim", () => {
  const previous = new Map([[1, { ownerUserId: null, pondId: 900 }]]);
  const events = detectAtBats(previous, [owned(1, 11)], { now: NOW });
  assert.equal(events[0].at_bat_type, "pond_claim");
  assert.equal(events[0].previous_pond_id, 900);
});

check("agent to agent is a transfer", () => {
  const previous = new Map([[1, { ownerUserId: 11, pondId: null }]]);
  const events = detectAtBats(previous, [owned(1, 12)], { now: NOW });
  assert.equal(events[0].at_bat_type, "other_transfer");
  assert.equal(events[0].previous_owner_id, 11);
});

check("unchanged ownership produces no event", () => {
  const previous = new Map([[1, { ownerUserId: 11, pondId: null }]]);
  assert.equal(detectAtBats(previous, [owned(1, 11)], { now: NOW }).length, 0);
});

check("our own sweep is flagged so it isn't credited as a chance", () => {
  const previous = new Map([[1, { ownerUserId: 11, pondId: null }]]);
  const events = detectAtBats(previous, [owned(1, null, 900)], { sweptIds: new Set([1]), now: NOW });
  assert.equal(events[0].is_battr_sweep, true);
});

console.log("\nUnit — At Bats metrics");

check("conversion and retention are computed per agent", () => {
  const atBats = [
    { contact_id: 1, at_bat_type: "brand_new_lead", at_bat_timestamp: daysAgo(30), new_owner_id: 11, is_battr_sweep: false },
    { contact_id: 2, at_bat_type: "pond_claim", at_bat_timestamp: daysAgo(20), new_owner_id: 11, is_battr_sweep: false },
  ];
  const contacts = new Map([
    [1, { crm_stage_exid: 8, owner_user_id: 11 }], // converted, retained
    [2, { crm_stage_exid: 2, owner_user_id: 12 }], // neither
  ]);
  const [row] = summarizeAgents(atBats, contacts, { convertedStageExids: [8, 106], userNames: new Map([[11, "Nicole Miller"]]), now: NOW });
  assert.equal(row.agent, "Nicole Miller");
  assert.equal(row.atBats, 2);
  assert.equal(row.converted, 1);
  assert.equal(row.retained, 1);
  assert.equal(formatRate(row.conversionRate), "50.0%");
  assert.equal(row.pondClaims, 1);
});

check("swept leads are excluded from an agent's denominator", () => {
  const atBats = [{ contact_id: 1, at_bat_type: "other_transfer", at_bat_timestamp: daysAgo(5), new_owner_id: 11, is_battr_sweep: true }];
  assert.equal(summarizeAgents(atBats, new Map(), { now: NOW }).length, 0);
});

check("an agent with no at bats renders -- , never 0%", () => {
  assert.equal(formatRate(null), "--");
  assert.equal(formatRate(0), "0.0%");
});

check("at bats outside the window are ignored", () => {
  const atBats = [{ contact_id: 1, at_bat_type: "brand_new_lead", at_bat_timestamp: daysAgo(400), new_owner_id: 11, is_battr_sweep: false }];
  assert.equal(summarizeAgents(atBats, new Map(), { windowDays: 180, now: NOW }).length, 0);
});

// ------------------------------------------------------------- agent alerts

console.log("\nUnit — per-agent alerts");

const record = (over) => ({ id: 1, name: "A Lead", ownerId: 11, owner: "Nicole Miller", status: "at_risk", daysSinceTouch: 8, contact: { owner_group_ids: [] }, ...over });

check("digests group non-compliant leads by owning agent", () => {
  const digests = buildAgentDigests([
    record({ id: 1 }),
    record({ id: 2, status: "neglected" }),
    record({ id: 3, ownerId: 12, owner: "Brett Smith" }),
    record({ id: 4, status: "compliant" }),
  ]);
  assert.equal(digests.length, 2);
  const nicole = digests.find((d) => d.agentId === 11);
  assert.equal(nicole.atRisk.length, 1);
  assert.equal(nicole.neglected.length, 1);
});

check("an agent with a clean board gets no digest", () => {
  assert.equal(buildAgentDigests([record({ status: "compliant" })]).length, 0);
});

check("an exempt agent's leads are excluded in list mode too", () => {
  // This lived only in classifySimple, so once "lists" became the default the
  // exemption silently stopped applying.
  assert.equal(isExemptAgent("Mike Roland", rules), true);
  assert.equal(isExemptAgent("mike roland", rules), true, "matching is case-insensitive");
  assert.equal(isExemptAgent("Nicole Miller", rules), false);
  assert.equal(isExemptAgent(null, rules), false);
});

check("the paused owner-group gets no alerts", () => {
  const digests = buildAgentDigests([record({ contact: { owner_group_ids: [52555] } })], { excludeGroupIds: [52555] });
  assert.equal(digests.length, 0);
});

check("the digest leads with the admin message and flags what is sweeping", () => {
  const [digest] = buildAgentDigests([record({ status: "neglected", name: "Long Gone" })]);
  const text = renderDigestText(digest);
  assert.match(text, /too long without a call, text or email from you/);
  assert.match(text, /WAY OVERDUE \(1\)/);
  assert.match(text, /Long Gone/);
  assert.match(text, /only moved to the pond after it has been flagged/);
  assert.match(text, /^Hi /, "it greets the agent");
});

check("a lead already swept tonight is never listed as still savable", () => {
  // The digest is built after the sweep loop, so a neglected record may be a
  // lead the agent still holds or one that just left. Telling them to "reach
  // out today to keep" a lead that is already in the pond is how an alert
  // stops being read.
  const [digest] = buildAgentDigests(
    [record({ id: 7, status: "neglected", name: "Already Gone" }), record({ id: 8, status: "neglected", name: "Still Yours" })],
    { sweptIds: new Set([7]) }
  );
  assert.equal(digest.swept.length, 1);
  assert.equal(digest.neglected.length, 1);

  const text = renderDigestText(digest);
  assert.match(text, /WAY OVERDUE \(1\)[\s\S]*Still Yours/);
  assert.match(text, /MOVED TO THE POND TONIGHT \(1\)[\s\S]*Already Gone/);
  assert.ok(
    text.indexOf("Still Yours") < text.indexOf("Already Gone"),
    "what the agent can still act on comes first"
  );
});

check("an agent whose leads were all swept gets no task to work", async () => {
  const digests = buildAgentDigests([record({ id: 7, status: "neglected" })], { sweptIds: new Set([7]) });
  assert.equal(digests.length, 1, "they still get a record of what left");
  const { delivered } = await deliverDigests(digests, { channel: "fub_task", dry: true, log: () => {} });
  assert.equal(delivered.length, 0, "there is nothing left for them to do");
});

check("the fub_task anchors on a lead the agent still owns", async () => {
  const digests = buildAgentDigests(
    [record({ id: 7, status: "neglected", daysSinceTouch: 40 }), record({ id: 8, status: "at_risk", daysSinceTouch: 9 })],
    { sweptIds: new Set([7]) }
  );
  const { delivered } = await deliverDigests(digests, { channel: "fub_task", dry: true, log: () => {} });
  assert.equal(delivered[0].via, "fub_task:8", "never anchor a task on a lead sitting in a pond");
});

check("a lead who reached out and heard nothing back is found", () => {
  const withTouch = (over) => ({ ...record({}), contact: { owner_group_ids: [], _touch: over } });
  const found = findUnansweredInbound(
    [
      withTouch({ lastInbound: NOW - 6 * DAY_MS, lastOutbound: NOW - 20 * DAY_MS }), // waiting 6 days
      withTouch({ lastInbound: NOW - 30 * DAY_MS, lastOutbound: NOW - 20 * DAY_MS }), // answered since
      withTouch({ lastInbound: 0, lastOutbound: NOW - 20 * DAY_MS }), // never reached out
      withTouch({ lastInbound: NOW - 1 * DAY_MS, lastOutbound: 0 }), // called an hour ago, give them a day
    ],
    2,
    NOW
  );
  assert.equal(found.length, 1);
  assert.equal(found[0].waitingDays, 6);
});

check("the longest wait is listed first", () => {
  const withTouch = (days) => ({ ...record({}), contact: { owner_group_ids: [], _touch: { lastInbound: NOW - days * DAY_MS, lastOutbound: 0 } } });
  const found = findUnansweredInbound([withTouch(4), withTouch(19), withTouch(9)], 2, NOW);
  assert.deepEqual(found.map((f) => f.waitingDays), [19, 9, 4]);
});

check("an unanswered lead earns an agent an email on its own", () => {
  // They are compliant on the clock — inbound reset it — so without this they
  // would generate no alert at all, which is the opposite of what we want.
  const waiting = { ...record({ id: 60, status: "compliant" }), waitingDays: 5 };
  const [digest] = buildAgentDigests([], { unanswered: [waiting] });
  assert.equal(digest.unanswered.length, 1);
  assert.equal(digest.atRisk.length, 0);

  const text = renderDigestText(digest);
  assert.match(text, /THEY CONTACTED YOU AND NOBODY HAS CALLED THEM BACK \(1\)/);
  assert.match(text, /waiting 5 days for a call back/);
});

check("the unanswered come first — before what is about to be swept", () => {
  const waiting = { ...record({ id: 61, name: "Called Us", status: "compliant" }), waitingDays: 3 };
  const [digest] = buildAgentDigests([record({ id: 62, name: "Going Soon", status: "neglected" })], {
    unanswered: [waiting],
  });
  const text = renderDigestText(digest);
  assert.ok(text.indexOf("Called Us") < text.indexOf("Going Soon"), "someone waiting on us outranks everything else");
});

check("an exempt agent's unanswered leads still generate no alert", () => {
  const waiting = { ...record({ id: 63 }), contact: { owner_group_ids: [52555] }, waitingDays: 5 };
  assert.equal(buildAgentDigests([], { unanswered: [waiting], excludeGroupIds: [52555] }).length, 0);
});

check("a dry delivery sends nothing but still reports what it would send", async () => {
  const digests = buildAgentDigests([record({})]);
  const { delivered, failed } = await deliverDigests(digests, { channel: "fub_task", dry: true, log: () => {} });
  assert.equal(delivered.length, 1);
  assert.equal(failed.length, 0);
  assert.match(delivered[0].via, /^fub_task:/);
});

check("a missing Resend key is one setup failure, not thirty agent failures", async () => {
  const before = process.env.RESEND_API_KEY;
  delete process.env.RESEND_API_KEY;
  try {
    const digests = buildAgentDigests([record({ id: 1 }), record({ id: 2, ownerId: 12, owner: "Brett Smith" })]);
    const { delivered, failed } = await deliverDigests(digests, { channel: "email", dry: false, log: () => {} });
    assert.equal(delivered.length, 0);
    assert.equal(failed.length, 1, "one failure naming the real cause, not one per agent");
    assert.match(failed[0].reason, /RESEND_API_KEY/);
  } finally {
    if (before !== undefined) process.env.RESEND_API_KEY = before;
  }
});

check("a dry run never tries to send, key or no key", async () => {
  const before = process.env.RESEND_API_KEY;
  delete process.env.RESEND_API_KEY;
  try {
    const digests = buildAgentDigests([record({})]);
    const usersById = new Map([[11, { id: 11, email: "agent@example.com" }]]);
    const { delivered, failed } = await deliverDigests(digests, { channel: "email", usersById, dry: true, log: () => {} });
    assert.equal(failed.length, 0);
    assert.equal(delivered[0].via, "email:agent@example.com", "the shadow run shows who would get one");
  } finally {
    if (before !== undefined) process.env.RESEND_API_KEY = before;
  }
});

check("email is the configured channel", () => {
  // Battr emailed each agent; report_only would be a downgrade from what agents
  // get today, so the engine defaults to email rather than silence.
  const src = readFileSync(join(ROOT, "scripts", "battr-audit.mjs"), "utf8");
  assert.match(src, /BATTR_ALERT_CHANNEL \|\| "email"/);
});

check("email delivery fails loudly when an agent has no address on file", async () => {
  const digests = buildAgentDigests([record({})]);
  const { delivered, failed } = await deliverDigests(digests, { channel: "email", usersById: new Map(), dry: true, log: () => {} });
  assert.equal(delivered.length, 0);
  assert.match(failed[0].reason, /no email address/);
});

// --------------------------------------------------------------- email setup

console.log("\nUnit — email setup");

check("an unverified sending domain is named in words, not a status code", () => {
  // The most likely first-run failure, and the least self-explanatory one.
  const msg = describeError(403, '{"message":"The domain is not verified. Please verify a domain"}');
  assert.match(msg, /not verified/);
  assert.match(msg, /Verify it under Domains/);
  assert.ok(msg.includes(fromAddress()), "it has to say which address was refused");
});

check("a bad key reads as a key problem", () => {
  assert.match(describeError(401, '{"message":"Invalid API key"}'), /RESEND_API_KEY repository secret/);
});

check("an unrecognized failure still carries the status and body", () => {
  assert.match(describeError(500, "upstream exploded"), /Resend 500: upstream exploded/);
});

check("the from address falls back to the site's verified sender", () => {
  const before = { from: process.env.BATTR_REPORT_FROM, home: process.env.HOMEOWNER_FROM_EMAIL };
  try {
    delete process.env.BATTR_REPORT_FROM;
    process.env.HOMEOWNER_FROM_EMAIL = "The Roland Team <home@therolandteam.com>";
    assert.equal(fromAddress(), "The Roland Team <home@therolandteam.com>");

    process.env.BATTR_REPORT_FROM = "LeadSweep <override@therolandteam.com>";
    assert.equal(fromAddress(), "LeadSweep <override@therolandteam.com>", "an explicit setting wins");

    delete process.env.BATTR_REPORT_FROM;
    delete process.env.HOMEOWNER_FROM_EMAIL;
    assert.equal(fromAddress(), "The Roland Team <leadsweep@therolandteam.com>", "the built-in default is the LeadSweep mailbox");
  } finally {
    if (before.from === undefined) delete process.env.BATTR_REPORT_FROM;
    else process.env.BATTR_REPORT_FROM = before.from;
    if (before.home === undefined) delete process.env.HOMEOWNER_FROM_EMAIL;
    else process.env.HOMEOWNER_FROM_EMAIL = before.home;
  }
});

check("mailConfigured is what gates every send", () => {
  const before = process.env.RESEND_API_KEY;
  try {
    delete process.env.RESEND_API_KEY;
    assert.equal(mailConfigured(), false);
    process.env.RESEND_API_KEY = "re_test";
    assert.equal(mailConfigured(), true);
  } finally {
    if (before === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = before;
  }
});

check("the subject leads with whoever is waiting on a call back", () => {
  const waiting = digestSubject({ atRisk: [{ id: 1 }], neglected: [{ id: 2 }], unanswered: [{ id: 3 }] });
  assert.match(waiting, /^1 lead waiting on a call back, 2 more need a call or text$/);

  const plain = digestSubject({ atRisk: [1, 2], neglected: [1], unanswered: [] });
  assert.equal(plain, "3 of your leads need a call or text");
});

// ------------------------------------------------------------- CSV importer

console.log("\nUnit — At Bats CSV import");

check("the CSV parser handles quoted fields with commas", () => {
  const rows = parseCsv('Name,Source\n"Smith, John",Zillow\n');
  assert.deepEqual(rows[1], ["Smith, John", "Zillow"]);
});

check("column names are matched loosely", () => {
  const headers = ["FUB ID", "Changed At", "At Bat Type", "To"];
  assert.equal(findColumn(headers, ["fub id", "contact id"]), 0);
  assert.equal(findColumn(headers, ["at bat timestamp", "changed at"]), 1);
  assert.equal(findColumn(headers, ["nonexistent"]), -1);
});

check("export rows map onto ledger events", () => {
  const rows = parseCsv('FUB ID,Name,At Bat Type,Changed At,To,Source\n41460,Javier Martinez,Pond Claim,2026-08-01,Quetza Adame,Ylopo\n');
  const { events } = mapRows(rows);
  assert.equal(events.length, 1);
  assert.equal(events[0].contact_id, 41460);
  assert.equal(events[0].at_bat_type, "pond_claim");
  assert.equal(events[0].imported, true);
  assert.match(events[0].at_bat_timestamp, /^2026-08-01/);
});

check("rows without a usable id or date are dropped, not guessed at", () => {
  const rows = parseCsv("FUB ID,Changed At\n,2026-08-01\nabc,2026-08-01\n41460,\n");
  assert.equal(mapRows(rows).events.length, 0);
});

// ------------------------------------------------------------------ end-to-end

/** A stand-in FUB API serving fixtures, so the real client code is exercised. */
function fixtureServer({ failTextsFor = [], now = Date.now(), extra = {}, failPaths = [] } = {}) {
  // Dates here are relative to `now` (the wall clock, unless a test pins one),
  // not the frozen NOW the unit tests use. The end-to-end run is a subprocess
  // with its own Date.now(), so fixtures built from a fixed date drift a day
  // further from their intended tier every day — this suite passed on the 3rd
  // and failed on the 4th for no other reason. A test that rots on the
  // calendar is worse than no test. Live paths that also depend on
  // sweepsStartOn or the Tue–Fri sweep filter pass a pinned `now` and the
  // same instant as BATTR_NOW so they stay on the evening they are testing.
  const origin = new Date(now).getTime();
  const ago = (n) => new Date(origin - n * DAY_MS).toISOString();

  // Early-stage leads older than 10 days land in Warm Back Up (at risk >10d,
  // neglected >13d), which is what these fixtures exercise.
  const warm = (over) => lead({ stage: "Lead", created: ago(60), ...over });
  const people = [
    // compliant
    warm({ id: 101, name: "Fresh Contact", assignedTo: "Nicole Miller", assignedUserId: 11 }),
    // at risk
    warm({ id: 102, name: "Going Quiet", assignedTo: "Nicole Miller", assignedUserId: 11 }),
    // neglected — warned four days ago, so the interlock is satisfied
    warm({ id: 103, name: "Long Gone", assignedTo: "Brett Smith", assignedUserId: 12, customBattrAtRiskSince: ago(4) }),
    // neglected, but unworkable — report only
    warm({ id: 104, name: "Bad Number", assignedTo: "Brett Smith", assignedUserId: 12, tags: ["BAD_PHONE"], customBattrAtRiskSince: ago(4) }),
    // Under Contract: no TEAM list covers it, so it is never nudged by them or swept. Since
    // 10 Dec 2026 it is a live-stage client (nudge + escalate); called two days ago, so compliant.
    warm({ id: 105, name: "In Escrow", assignedTo: "Brett Smith", assignedUserId: 12, stage: "Under Contract" }),
    // NEGLECTED ON CALLS, but texted three days ago. FUB will not serve texts
    // in bulk, so the first pass cannot see that and reads this lead as
    // abandoned. The per-person backfill is the only thing that saves it, and
    // saving it is the whole point: this is a lead an agent actually worked.
    warm({ id: 106, name: "Texted Recently", assignedTo: "Brett Smith", assignedUserId: 12, customBattrAtRiskSince: ago(4) }),
  ];

  // Each one sits in the middle of its tier, not on a boundary, so a run at any
  // hour of any day lands in the same place: compliant <10d, at risk 10-13d,
  // neglected >13d.
  const calls = [
    { personId: 101, created: ago(2), isIncoming: false },
    { personId: 102, created: ago(12), isIncoming: false },
    { personId: 103, created: ago(40), isIncoming: false },
    { personId: 104, created: ago(40), isIncoming: false },
    { personId: 105, created: ago(2), isIncoming: false },
    { personId: 106, created: ago(40), isIncoming: false },
  ];

  // Served ONLY per person, exactly as FUB does it.
  const textsByPerson = { 106: [{ personId: 106, created: ago(3), isIncoming: false }] };

  const routes = {
    "/users": { users: [{ id: 11, name: "Nicole Miller" }, { id: 12, name: "Brett Smith" }] },
    "/ponds": { ponds: [{ id: 900, name: "Shark Tank" }, { id: 901, name: "Money Time" }, { id: 11, name: "Missed Opportunities" }] },
    "/people": { people: [...people, ...(extra.people ?? [])] },
    "/calls": { calls: [...calls, ...(extra.calls ?? [])] },
    // Upcoming task / appointment hold (10 Dec 2026). Served whole; the engine judges the dates.
    "/tasks": { tasks: extra.tasks ?? [] },
    "/appointments": { appointments: extra.appointments ?? [] },
    // NOT listed: /textMessages. The handler below answers it the way FUB does
    // — 400 in bulk, the thread when a personId is given.
    "/emails": { emails: [] },
    // The interlock field, as FUB returns it once Battr has created it. Without
    // this the stamp can never be read, and before the rule carried the
    // interlock that silently did not matter — the fixture was passing for the
    // wrong reason.
    "/customFields": {
      customfields: [{ id: 1, name: "customBattrAtRiskSince", label: "Battr At Risk Since", type: "date" }],
    },
  };

  const writes = [];
  const server = createServer((req, res) => {
    if (req.method !== "GET") {
      writes.push(`${req.method} ${req.url}`);
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end("{}");
    }
    const url = new URL(req.url, "http://localhost");
    const path = url.pathname;
    if (failPaths.includes(path)) {
      res.writeHead(403, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ errorMessage: "forbidden" }));
    }

    // Confirmed live: FUB refuses a bulk text read and serves one person's
    // thread. Reproducing both halves is what makes the backfill path testable;
    // a fixture that answers the bulk read with [] tests the opposite of
    // production and reports success.
    if (path === "/textMessages") {
      const personId = url.searchParams.get("personId");
      if (!personId) {
        res.writeHead(400, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ errorMessage: "personId, threadId, phone ... must be specified" }));
      }
      // A lead whose thread cannot be read (a real failure mode: a 4xx on one person).
      if (failTextsFor.includes(Number(personId))) {
        res.writeHead(403, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ errorMessage: "forbidden for this person" }));
      }
      const textmessages = textsByPerson[personId] ?? [];
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ textmessages, _metadata: { total: textmessages.length } }));
    }

    const body = routes[path] ?? {};
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ...body, _metadata: { total: Object.values(body)[0]?.length ?? 0 } }));
  });

  return { server, writes };
}

const run = (env) =>
  new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [join(ROOT, "scripts", "battr-audit.mjs"), "--dry"],
      // GITHUB_STEP_SUMMARY is blanked deliberately: the engine appends its
      // report there when set, and a fixture run must never write test data
      // into the real job summary where it reads as live output.
      // BATTR_LOG_DIR sends the run's reports, undo logs, at-bats ledger and
      // ownership snapshot to a scratch directory. Without it a test run writes
      // into the real battr-logs and the cleanup below deletes it — audit trail,
      // ownership baseline and all.
      { cwd: ROOT, env: { ...process.env, GITHUB_STEP_SUMMARY: "", BATTR_LOG_DIR: SCRATCH_LOGS, ...env } },
      (err, stdout, stderr) => (err ? reject(new Error(`${err.message}\n${stderr}`)) : resolve({ stdout, stderr }))
    );
  });

/** The same engine WITHOUT --dry, the way the nightly job runs it. */
const runNightly = (env) =>
  new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [join(ROOT, "scripts", "battr-audit.mjs")],
      { cwd: ROOT, env: { ...process.env, GITHUB_STEP_SUMMARY: "", BATTR_LOG_DIR: SCRATCH_LOGS, ...env } },
      (err, stdout, stderr) => (err ? reject(new Error(`${err.message}\n${stderr}`)) : resolve({ stdout, stderr }))
    );
  });

console.log("\nEnd-to-end — engine against a fixture API");

const { server, writes } = fixtureServer();
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;

try {
  const { stdout, stderr } = await run({
    FUB_API_KEY: "test-key",
    FUB_API_BASE: `http://127.0.0.1:${port}`,
    BATTR_LIVE: "",
  });

  // Debug aid: BATTR_TEST_DUMP=/path writes the fixture run's report there so it can be read.
  if (process.env.BATTR_TEST_DUMP) writeFileSync(process.env.BATTR_TEST_DUMP, stdout);

  check("the run completes and prints a report", () => {
    assert.match(stdout, /# Battr audit/);
    assert.match(stdout, /DRY RUN/);
  });

  check("it audits the full population", () => {
    assert.match(stderr, /6 leads in the audit population/);
  });

  check("a lead worked only by text is rescued from the sweep", () => {
    // The end of the texts problem, proved against a fixture that refuses the
    // bulk read exactly as FUB does. Lead 106's last call was 40 days ago and
    // its last text 3 days ago: neglected on the first pass, compliant after
    // the backfill. Without this the sweep takes it off the agent who worked it.
    assert.match(stderr, /texts: NOT available in bulk/, "the fixture must reproduce FUB's 400");
    assert.match(stderr, /verifying 4 candidate leads person by person/, "only candidate leads are looked up, each one");
    assert.match(
      stderr,
      /verified: 4 of 4 candidates read cleanly, 0 held as UNVERIFIED — at risk 1 → 1, neglected 3 → 2/,
      "one text moved one lead out of neglected, and moved nobody in"
    );
  });

  check("with the opt-in on, a complete backfill lets the run act — and the notes carry real day counts", () => {
    // The gap is reported closed, and because Mike has opted in the run now plans the
    // nudge and (once sweeping has started) the sweep — a dry run, so nothing is
    // written. The note text is what an agent reads: it must carry a NUMBER, never
    // "undefined". It must NOT pin WHICH number: a nightly run starts at ~1 AM and is
    // judged as of the previous 7 PM, so the same fixture lead reads 11 days then and
    // 12 in the daytime. (That pinned "12" failed the first live night's self-test.)
    assert.match(stderr, /verified: 4 of 4 candidates read cleanly/, "the gap is reported closed");
    // Dry-run logs slice the JSON at 160 chars. "LeadSweep audit" is longer than
    // the old subject, so the source name can fall off the end of that slice.
    assert.match(stderr, /POST \/notes \{"personId":102.*\d+ days with no outreach\. Source:/, "nudge names a day count");
    // Whether a night sweeps depends on the AUDIT instant, not the wall clock: it has a
    // start date (rules.sweepsStartOn) and runs Tue-Fri only (a Monday-evening audit,
    // started at 1 AM Tuesday, does not). So ask the run itself whether it was holding.
    if (/sweeps on hold until|sweeps skipped:/.test(stderr)) {
      assert.doesNotMatch(stderr, /POST \/notes \{"personId":103/, "no sweep note on a night that does not sweep");
    } else {
      assert.match(stderr, /POST \/notes \{"personId":103.*LeadSweep: swept to the Shark Tank pond after \d+ days with no outreach/, "sweep note names a day count");
    }
    assert.doesNotMatch(stderr, /undefined days/, "no note may say undefined");
    assert.doesNotMatch(stdout, /Successfully swept/, "a dry run moves nothing");
  });

  check("it separates at-risk from neglected", () => {
    assert.match(stderr, /1 at risk, 2 neglected/);
  });

  check("the scoreboard names the agents", () => {
    assert.match(stdout, /Brett Smith/);
    assert.match(stdout, /Nicole Miller/);
  });

  check("a dry run issues zero writes to FUB", () => {
    assert.equal(writes.length, 0, `expected no writes, got: ${writes.join(", ")}`);
    assert.match(stderr, /no writes issued/);
  });

  check("the report offers an undo command", () => {
    assert.match(stdout, /--undo=/);
  });

  check("the excluded count says where the exclusions happened", () => {
    // The 22 Sep regression. Before the paused-agent fix, a lead owned by an
    // exempt agent entered the combined list and was marked excluded after the
    // union, so the Excluded line counted it. After the fix the same lead
    // carries the paused marker and is filtered at membership, so it never
    // reaches that line — the run printed "Excluded: 10" where the night
    // before printed 823, while auditing exactly the same 813 leads.
    //
    // Nothing had changed about who was protected. The number that said so had
    // stopped counting most of them. A single figure that can halve because a
    // lead was filtered one step earlier is not reporting an exclusion, it is
    // reporting an implementation detail.
    assert.match(stdout, /- Excluded: \*\*\d+\*\*/, "the total must be the bold number");
    assert.match(stdout, /never entered the audit list/, "and it must break down by where");
    assert.match(stdout, /removed after it/);
  });

  check("the report opens with tonight at a glance: mode, our count, the would-be nudges, every flagged lead's rule", () => {
    assert.match(stdout, /## Tonight at a glance/);
    assert.match(stdout, /\*\*Our verified at-risk count: \d+\*\*/);
    assert.match(stdout, /Leads we could NOT verify/);
    assert.match(stdout, /Would-be nudges tonight: \*\*\d+\*\*/);
    // Before sweeping starts the sweep line is a preview of the first sweep night, never "tonight".
    assert.match(stdout, /Would-be sweeps tonight|Sweep preview for the first sweep night/);
    if (/Sweep preview for the first sweep night/.test(stdout)) assert.doesNotMatch(stdout, /Would-be sweeps tonight/);
    assert.match(stdout, /### Every lead we flag, and the rule that flagged it/);
    // The rule names the list, the stage, the days and the window.
    assert.match(stdout, /Warm Back Up: [A-Za-z ]+, \d+d quiet > 10d/);
    assert.ok(stdout.indexOf("## Tonight at a glance") < stdout.indexOf("## Summary"), "it comes first");
  });
} finally {
  server.close();
  // Only ever the scratch directory. Removing ROOT/battr-logs here destroyed the
  // committed audit trail and state/ownership.csv every time the suite ran.
  rmSync(SCRATCH_LOGS, { recursive: true, force: true });
}

// ---- a lead whose history cannot be read is HELD, and the kill switch holds -------
{
  const bad = fixtureServer({ failTextsFor: [102] });
  await new Promise((r) => bad.server.listen(0, "127.0.0.1", r));
  const badPort = bad.server.address().port;
  try {
    const { stdout, stderr } = await run({ FUB_API_KEY: "test-key", FUB_API_BASE: `http://127.0.0.1:${badPort}`, BATTR_LIVE: "" });

    check("a lead whose texts cannot be read is held as unverified — never read as 'no contact'", () => {
      assert.match(stderr, /1 held as UNVERIFIED/, "exactly the one lead whose lookup failed");
      assert.match(stdout, /### Unverified leads — held, not acted on \(1\)/);
      assert.match(stdout, /Going Quiet \(#102\)[^\n]*texts could not be read/, "listed with the reason");
      assert.doesNotMatch(stderr, /POST \/notes \{"personId":102/, "an unverified lead is never nudged");
      assert.doesNotMatch(stdout, /Every lead we flag[\s\S]*Going Quiet \(#102\)[\s\S]*## Summary/, "and is not in the flagged list");
    });

    check("one failed lookup does not hold the rest of the night", () => {
      // Before: any failed lead made the whole pass incomplete and held every lead.
      assert.match(stderr, /verified: 3 of 4 candidates read cleanly/);
      assert.match(stderr, /0 at risk, 2 neglected/, "the other leads are still classified: 102 held, 103 and 104 neglected, 106 rescued by its text");
    });
  } finally {
    bad.server.close();
  }

  const live = fixtureServer();
  await new Promise((r) => live.server.listen(0, "127.0.0.1", r));
  const livePort = live.server.address().port;
  try {
    // The nightly job's own settings: no --dry, BATTR_LIVE=true — plus the force-dry hook.
    // The kill switch must still win, with zero writes.
    const { stdout, stderr } = await runNightly({ FUB_API_KEY: "test-key", FUB_API_BASE: `http://127.0.0.1:${livePort}`, BATTR_LIVE: "true", BATTR_FORCE_DRY_RUN: "true" });
    check("the kill switch holds with BATTR_LIVE=true and no --dry: a dry run, zero writes", () => {
      assert.match(stderr, /DRY RUN \(no writes\)/);
      assert.match(stdout, /DRY RUN — nothing was written/);
      assert.match(stdout, /It is forced \(/, "and the report says why");
      assert.deepEqual(live.writes, [], "not one POST, PUT or DELETE reached Follow Up Boss");
    });
  } finally {
    live.server.close();
  }

  // And the other half, which had never been tested end to end: with the switch OFF and
  // BATTR_LIVE=true the nightly run really writes — one note and one stamp on the
  // at-risk lead, nothing else (sweeping is on hold).
  //
  // Pin the clock to a Wednesday before sweepsStartOn. This test used the wall
  // clock, so on 1 Dec 2026 (the first sweep day) it failed: lead 103 was also
  // swept, and the run wrote two notes instead of one. (GitHub Actions run
  // 46713635416.) The date is a daytime instant so auditDate stays on the 25th.
  const HOLD_NOW = "2026-11-25T18:00:00.000Z"; // Wed 10:00 AM PT, before sweepsStartOn
  const wet = fixtureServer({ now: HOLD_NOW });
  await new Promise((r) => wet.server.listen(0, "127.0.0.1", r));
  const wetPort = wet.server.address().port;
  try {
    const { stdout, stderr } = await runNightly({ FUB_API_KEY: "test-key", FUB_API_BASE: `http://127.0.0.1:${wetPort}`, BATTR_LIVE: "true", BATTR_NOW: HOLD_NOW });
    check("live: with the switch off and BATTR_LIVE=true the night really writes its nudge, and only its nudge", () => {
      assert.equal(rules.forceDryRun, false, "Mike turned it live on 22 Nov 2026");
      assert.match(stderr, /LIVE/);
      assert.doesNotMatch(stdout, /DRY RUN — nothing was written/);
      const notes = wet.writes.filter((w) => /^POST \/notes/.test(w));
      assert.equal(notes.length, 1, "exactly one note: lead 102, the one verified at-risk lead");
      assert.ok(wet.writes.some((w) => /^PUT \/people\/102/.test(w)), "and its stamp");
      assert.ok(!wet.writes.some((w) => /\/people\/10[3-6]/.test(w)), "no other lead is touched, and nobody is swept (sweeping is paused)");
      assert.match(stderr, /sweeps on hold until/);
    });
  } finally {
    wet.server.close();
  }

  // The same live path on the first sweep day: the nudge still goes out, and
  // the neglected lead that was already warned is actually swept.
  const SWEEP_NOW = "2026-12-01T18:00:00.000Z"; // Tue 10:00 AM PT, first sweep day
  const wetSweep = fixtureServer({ now: SWEEP_NOW });
  await new Promise((r) => wetSweep.server.listen(0, "127.0.0.1", r));
  const wetSweepPort = wetSweep.server.address().port;
  try {
    const { stdout, stderr } = await runNightly({ FUB_API_KEY: "test-key", FUB_API_BASE: `http://127.0.0.1:${wetSweepPort}`, BATTR_LIVE: "true", BATTR_NOW: SWEEP_NOW });
    check("live: on the first sweep day the night writes its nudge and sweeps the warned neglected lead", () => {
      assert.match(stderr, /LIVE/);
      assert.doesNotMatch(stdout, /DRY RUN — nothing was written/);
      assert.doesNotMatch(stderr, /sweeps on hold until/);
      const notes = wetSweep.writes.filter((w) => /^POST \/notes/.test(w));
      assert.equal(notes.length, 2, "nudge on 102 and sweep note on 103");
      assert.ok(wetSweep.writes.some((w) => /^PUT \/people\/102/.test(w)), "at-risk stamp on 102");
      assert.ok(wetSweep.writes.some((w) => /^PUT \/people\/103/.test(w)), "103 is swept to a pond");
      assert.ok(!wetSweep.writes.some((w) => /\/people\/10[4-6]/.test(w)), "unworkable and recently-texted leads are not touched");
      // Live mode does not log [dry] POST bodies; the report is the record of what ran.
      assert.match(stdout, /## Swept to pond \(1\)/);
      assert.match(stdout, /\| Long Gone \| Brett Smith \| Shark Tank \| 40 \|/);
      assert.match(stdout, /Going Quiet \(#102\)/);
    });
  } finally {
    wetSweep.server.close();
  }
}

check("hard caps: over the nightly total NOTHING is done; otherwise the per-agent limit; worst first", () => {
  const lead = (id, owner, days) => ({ id, owner, daysSinceTouch: days, name: `L${id}`, stage: "Lead", source: "Zillow" });

  // Over the total: nothing, whoever owns the leads (one agent with 51 is as wrong as 51 agents).
  const many = Array.from({ length: 51 }, (_, i) => lead(i + 1, "Agent A", 10 + i));
  const tripped = planCaps(many, { perAgent: 10, total: 50 });
  assert.equal(tripped.tripped, true);
  assert.equal(tripped.send.length, 0, "nothing is sent");
  assert.equal(tripped.held.length, 51, "the whole list is handed to Mike");
  assert.equal(tripped.total, 51);

  // Exactly at the total is allowed.
  assert.equal(planCaps(Array.from({ length: 50 }, (_, i) => lead(i, `Agent ${i % 7}`, 5)), { perAgent: 10, total: 50 }).tripped, false);

  // Under the total: 10 per agent, the most overdue first, the rest held with a reason.
  const one = Array.from({ length: 14 }, (_, i) => lead(i + 1, "Agent A", i + 1));
  const plan = planCaps([...one, lead(99, "Agent B", 3)], { perAgent: 10, total: 50 });
  assert.equal(plan.tripped, false);
  assert.equal(plan.send.filter((l) => l.owner === "Agent A").length, 10);
  assert.equal(plan.send.filter((l) => l.owner === "Agent B").length, 1);
  assert.equal(plan.held.length, 4);
  assert.ok(plan.held.every((h) => /per-agent limit/.test(h.holdReason)));
  assert.ok(Math.min(...plan.send.filter((l) => l.owner === "Agent A").map((l) => l.daysSinceTouch)) >= 5, "the 4 least overdue are the ones held");

  assert.match(renderCapList(many.slice(0, 2)), /Agent A \(2\)\n  • L1 \(#1\)/);

  // The limits themselves, and that both nudges and sweeps use them.
  assert.equal(rules.maxNudgesPerAgentPerNight, 10);
  assert.equal(rules.maxNudgesPerNight, 50);
  assert.equal(rules.maxSweepsPerAgentPerNight, 10);
  assert.equal(rules.maxSweepsPerNight, 50);
  const src = readFileSync(join(ROOT, "scripts", "battr-audit.mjs"), "utf8");
  assert.match(src, /for \(const lead of \[\.\.\.nudgePlan\.send, \.\.\.blankNudgePlan\.send\]\)/, "nudges iterate the capped team plan, then the blank-timeframe batch");
  assert.match(src, /if \(sweepPlan\.tripped\) break;/, "team sweeps stop when the total is exceeded");
  assert.match(src, /sendMail\(\{ to: rules\.alertEmail, subject, text \}\)/, "over the total, Mike is emailed the list");
  assert.equal(rules.alertEmail, "mike@therolandteam.com");
});

check("a backlog is warned 50 a night, most overdue first, 10 per agent — and only a fault night trips", () => {
  // 22 Nov 2026 (Mike, option 1). 171 leads were past their line the night this was decided.
  const agents = ["Patty", "Quetza", "Shantele", "Nik", "Anthony", "Sylvia", "Lynda", "Jason"];
  const backlog = Array.from({ length: 171 }, (_, i) => ({ id: i + 1, owner: agents[i % agents.length], daysSinceTouch: 10 + (i % 90), name: `L${i}`, stage: "Nurture", source: "Zillow" }));
  const opts = { perAgent: 10, total: 50, batch: 50, ceiling: 400, rank: (l) => l.daysSinceTouch };
  const plan = planCaps(backlog, opts);
  assert.equal(plan.tripped, false, "a backlog is not a fault");
  assert.equal(plan.send.length, 50, "50 tonight");
  assert.equal(plan.held.length, 121, "the rest wait their turn");
  for (const a of agents) assert.ok(plan.send.filter((l) => l.owner === a).length <= 10, `${a} has at most 10`);
  assert.ok(plan.held.every((h) => /per-agent limit|waiting its turn/.test(h.holdReason)));
  // Most overdue first: nothing held is more overdue than something sent to the same agent.
  for (const a of agents) {
    const sent = plan.send.filter((l) => l.owner === a).map((l) => l.daysSinceTouch);
    const held = plan.held.filter((l) => l.owner === a).map((l) => l.daysSinceTouch);
    if (sent.length && held.length) assert.ok(Math.min(...sent) >= Math.max(...held), `${a}: the most overdue go first`);
  }
  assert.ok(plan.nightsToClear >= 4 && plan.nightsToClear <= 6, `about 4-5 nights to clear 171, got ${plan.nightsToClear}`);

  // The next night: the 50 warned are stamped and drop out, the next 50 follow.
  const next = planCaps(backlog.filter((l) => !plan.sendIds.has(l.id)), opts);
  assert.equal(next.send.length, 50);
  assert.equal(next.send.filter((l) => plan.sendIds.has(l.id)).length, 0, "nobody is warned twice");

  // A fault night (18 Nov: 1,063) still does nothing and hands over the list.
  const fault = planCaps(Array.from({ length: 401 }, (_, i) => ({ id: i, owner: agents[i % 8], daysSinceTouch: 5 })), opts);
  assert.equal(fault.tripped, true);
  assert.equal(fault.send.length, 0);
  assert.equal(fault.held.length, 401);

  assert.equal(rules.maxNudgesPerNight, 50);
  assert.equal(rules.maxNudgeBacklog, 400);
  const src = readFileSync(join(ROOT, "scripts", "battr-audit.mjs"), "utf8");
  assert.match(src, /rank: overdueDays/, "the audit ranks by days PAST the line, not raw days quiet");
});

check("overdue means days past the lead's own line: 98 days on a 93-day list is less overdue than 30 on a 10-day list", () => {
  const rec = (listId, days) => ({ source_list_ids: [listId], daysSinceTouch: days, stage: "Nurture", contact: {} });
  assert.equal(overdueDays(rec(1109, 98)), 5, "Quarterly: 93-day line");
  assert.equal(overdueDays(rec(1106, 30)), 20, "Weekly: 10-day line");
  assert.ok(overdueDays(rec(1106, 30)) > overdueDays(rec(1109, 98)));
});

{
  // Resend allows 10 requests a second; on 23 Nov eight agents' emails died on a 429.
  const realFetch = globalThis.fetch;
  const oldKey = process.env.RESEND_API_KEY;
  process.env.RESEND_API_KEY = "test-key";
  let calls = 0;
  let outcome;
  try {
    globalThis.fetch = async () => {
      calls++;
      return calls <= 2
        ? new Response('{"name":"rate_limit_exceeded"}', { status: 429, headers: { "retry-after": "0" } })
        : new Response('{"id":"x"}', { status: 200 });
    };
    await sendMail({ to: "a@example.com", subject: "s", text: "t" });
    outcome = { calls };
    calls = 0;
    globalThis.fetch = async () => { calls++; return new Response("nope", { status: 401 }); };
    outcome.authError = await sendMail({ to: "a@example.com", subject: "s", text: "t" }).then(() => null, (e) => e.message);
    outcome.authCalls = calls;
  } finally {
    globalThis.fetch = realFetch;
    if (oldKey === undefined) delete process.env.RESEND_API_KEY; else process.env.RESEND_API_KEY = oldKey;
  }
  check("an email that hits Resend's rate limit is retried, not lost; a real error is not retried", () => {
    assert.equal(outcome.calls, 3, "two 429s then success");
    assert.match(outcome.authError, /rejected the API key/);
    assert.equal(outcome.authCalls, 1, "a 401 is not retried");
  });
}

check("a warning only counts for the stretch of silence it was issued in", () => {
  const T = (iso) => Date.parse(iso);
  // Stamped 22 Nov (audit at 7 PM PT = 03:00Z on the 23rd). Never touched since: current.
  assert.equal(warningIsCurrent("2026-11-22", T("2026-11-10T00:00:00Z")), true);
  assert.equal(warningIsCurrent("2026-11-22", 0), true, "never touched at all");
  // Agent called on the 24th: that warning is spent.
  assert.equal(warningIsCurrent("2026-11-22", T("2026-11-24T17:00:00Z")), false);
  // Touch on the stamp day BEFORE the 7 PM audit would have kept the lead off the list;
  // one landing in the hours before the run still counts as before the audit instant.
  assert.equal(warningIsCurrent("2026-11-22", T("2026-11-23T01:00:00Z")), true);
  // No stamp, or one we cannot read, is never a warning.
  assert.equal(warningIsCurrent(null, 0), false);
  assert.equal(warningIsCurrent("", 0), false);
  assert.equal(warningIsCurrent("not a date", 0), false);
  assert.equal(warningIsCurrent("2026-11-22T10:00:00Z", T("2026-11-22T11:00:00Z")), false, "a full timestamp is compared as is");
});

check("warned, worked, quiet again: the old stamp does not let the lead be swept without a fresh warning", () => {
  const person = (extra) => ({
    id: 900, name: "Warned Then Worked", stage: "Nurture", assignedTo: "Nicole Miller", tags: [],
    customBattrAtRiskSince: "2026-11-22", ...extra,
  });
  const worked = normalizeContact(person(), { lastOutbound: Date.parse("2026-11-24T18:00:00Z") }, {});
  assert.equal(worked.custom_fields.fub.customBattrAtRiskSince, null, "stamp from before the call is not a warning");
  assert.equal(worked.staleWarning, true);

  const stillQuiet = normalizeContact(person(), { lastOutbound: Date.parse("2026-11-01T18:00:00Z") }, {});
  assert.equal(stillQuiet.custom_fields.fub.customBattrAtRiskSince, "2026-11-22");
  assert.equal(stillQuiet.staleWarning, false);

  // And the list rule that makes a lead neglected needs the current stamp.
  const monthly = lists.find((l) => /Monthly Nurture/.test(l.name));
  const later = Date.parse("2027-03-01T12:00:00Z");
  const asNeglected = classifyForList(normalizeContact({ ...person({ timeframeId: 3 }), stage: "Nurture" }, { lastOutbound: Date.parse("2026-11-01T18:00:00Z") }, {}), monthly, later);
  const afterWork = classifyForList(normalizeContact({ ...person({ timeframeId: 3 }), stage: "Nurture" }, { lastOutbound: Date.parse("2026-11-24T18:00:00Z") }, {}), monthly, later);
  assert.equal(asNeglected, "neglected");
  assert.equal(afterWork, "at_risk", "back to at risk: it gets a new warning first");
});

check("a lead nudged last night is not nudged again even when the stamp has been wiped", () => {
  // 23-26 Nov 2026: leads carried `Battr Last Nudged` but no `Battr At Risk Since`, and were
  // re-warned every night. The last-nudged date now stands in for the stamp.
  const base = { id: 901, name: "Wiped Stamp", stage: "Nurture", assignedTo: "Nicole Miller", tags: [], customBattrAtRiskSince: null };
  const quiet = { lastOutbound: Date.parse("2026-11-01T18:00:00Z") };
  const nudged = normalizeContact({ ...base, customBattrLastNudged: "2026-11-25" }, quiet, {});
  assert.equal(nudged.custom_fields.fub.customBattrAtRiskSince, "2026-11-25", "warned: not nudged again");
  assert.equal(nudged.staleWarning, false);
  const never = normalizeContact(base, quiet, {});
  assert.equal(never.custom_fields.fub.customBattrAtRiskSince, null, "never warned: still nudged");
  // The agent worked it after the nudge: warned again next time it goes quiet.
  const worked = normalizeContact({ ...base, customBattrLastNudged: "2026-11-25" }, { lastOutbound: Date.parse("2026-11-27T18:00:00Z") }, {});
  assert.equal(worked.custom_fields.fub.customBattrAtRiskSince, null);
  assert.equal(worked.staleWarning, true);
  // The stamp still wins when both exist.
  const both = normalizeContact({ ...base, customBattrAtRiskSince: "2026-11-20", customBattrLastNudged: "2026-11-25" }, quiet, {});
  assert.equal(both.custom_fields.fub.customBattrAtRiskSince, "2026-11-20");
});

check("the audit reads the CURRENT warning, not the raw stamp, for nudges and the sweep interlock", () => {
  const src = readFileSync(join(ROOT, "scripts", "battr-audit.mjs"), "utf8");
  assert.doesNotMatch(src, /Boolean\(person\?\.\[fields\.atRiskSince\]\)/, "no raw-stamp check left in the nudge or sweep gates");
  assert.doesNotMatch(src, /Boolean\(peopleById\.get\(l\.id\)\?\.\[fields\.atRiskSince\]\)/);
  assert.match(src, /lead\.contact\?\.custom_fields\?\.fub\?\.customBattrAtRiskSince/);
});

check("safeguards: Battr's rules, sweeping paused, caps and verification on; the kill switch still exists", () => {
  assert.equal(rules.forceDryRun, false, "live since 22 Nov 2026 (Mike); set true to hold everything again");
  assert.equal(rules.profile, "battr");
  assert.equal(rules.sweepsStartOn, "2026-12-01", "sweeping starts with the run that audits Tue 1 Dec (Mike, 25 Nov 2026)");
  assert.ok(rules.maxUnverifiedShare > 0 && rules.maxUnverifiedShare <= 0.5);
  const src = readFileSync(join(ROOT, "scripts", "battr-audit.mjs"), "utf8");
  assert.match(src, /rules\.forceDryRun === true \|\| process\.env\.BATTR_FORCE_DRY_RUN === "true"/, "both the in-code switch and the env hook");
  assert.match(src, /process\.env\.BATTR_LIVE !== "true" \|\| forceDry/, "and BATTR_LIVE unset is still the fast brake");
});

check("the agent email lists only what the agent was warned about, and says plainly when sweeping is paused", () => {
  const src = readFileSync(join(ROOT, "scripts", "battr-audit.mjs"), "utf8");
  assert.match(src, /!nudgePlan\.heldIds\.has\(r\.id\)/, "a lead still waiting its turn is not in tonight's email");
  const base = { agent: "A", agentId: 1, atRisk: [], neglected: [{ id: 1, name: "X Lead", daysSinceTouch: 20 }], swept: [], unanswered: [] };
  assert.match(renderDigestText({ ...base, sweepsStartOn: "2027-01-01" }), /WAY OVERDUE \(1\)[\s\S]*Nothing is being moved out of your name right now/);
  assert.doesNotMatch(renderDigestText({ ...base, sweepsStartOn: "2027-01-01" }), /JAN/i);
});

check("the suite cannot delete the real audit trail", () => {
  // The guard for the bug above: if the e2e run is ever pointed back at the
  // repository's own battr-logs, the cleanup takes the ownership baseline with
  // it, and a run with no baseline used to mint an at bat for every contact in
  // the database.
  const src = readFileSync(join(HERE, "selftest.mjs"), "utf8");
  assert.ok(!/rmSync\(join\(ROOT, "battr-logs"\)/.test(src), "cleanup must never target the repo's battr-logs");
  assert.match(src, /BATTR_LOG_DIR: SCRATCH_LOGS/, "the e2e run must write to scratch");

  const engine = readFileSync(join(ROOT, "scripts", "battr-audit.mjs"), "utf8");
  assert.match(engine, /process\.env\.BATTR_LOG_DIR \|\| join\(ROOT, "battr-logs"\)/, "and the engine must honour it");
});

// ─── Reading FUB's own lists, rather than reimplementing them ───────────────
//
// The screenshots of 19 Sep showed the six audit lists living in Follow Up Boss
// as ordinary smart lists on Mike's account. That makes FUB's own membership
// readable, and FUB's answer is the answer: it is the list the agent opens.
// These cover the probe that establishes whether that route works.

await (async () => {
  const { normalize, baseName, isPondSide } = await import("./smartlists.mjs");

  // The module reads FUB_API_BASE once, at load. So the fixture is stood up
  // first, the env var set, and the client re-imported behind a cache-busting
  // query — the same dance the nextLink test above does. Awaiting the HTTP work
  // out here rather than inside check() keeps the pass tally honest: an async
  // check body resolves after the total has already been printed.
  {
    let calls = 0;
    let seen = null;
    const counter = createServer((req, res) => {
      calls++;
      seen = new URL(req.url, "http://127.0.0.1").searchParams;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ people: [{ id: 1 }], _metadata: { total: 26412 } }));
    });
    await new Promise((r) => counter.listen(0, "127.0.0.1", r));

    const totalless = createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ people: [] }));
    });
    await new Promise((r) => totalless.listen(0, "127.0.0.1", r));

    const previous = process.env.FUB_API_BASE;
    let counted;
    let totallessError = null;
    try {
      process.env.FUB_API_BASE = `http://127.0.0.1:${counter.address().port}`;
      const { FubClient: Counting } = await import(`./fub.mjs?count=${counter.address().port}`);
      counted = await new Counting("k", { dry: true, log: () => {} }).countPeople({ smartListId: 1105 });

      process.env.FUB_API_BASE = `http://127.0.0.1:${totalless.address().port}`;
      const { FubClient: Totalless } = await import(`./fub.mjs?count=${totalless.address().port}`);
      await new Totalless("k", { dry: true, log: () => {} })
        .countPeople({ smartListId: 7 })
        .catch((err) => {
          totallessError = err;
        });
    } finally {
      counter.close();
      totalless.close();
      if (previous === undefined) delete process.env.FUB_API_BASE;
      else process.env.FUB_API_BASE = previous;
    }

    check("a list size is read from the total, not counted by paging", () => {
      // A 26,000-lead pond must cost the same single call as a twelve-lead
      // list, or probing every list in one run is unaffordable and nobody runs
      // it. Counting returned rows instead would also report the cap as the
      // size — silent truncation wearing a number.
      assert.equal(counted, 26412);
      assert.equal(calls, 1, "one request, whatever the list's size");
      assert.equal(seen.get("limit"), "1", "and it must not pull a page of people");
      assert.equal(seen.get("smartListId"), "1105", "the list has to actually be selected");
    });

    check("a count with no total is an error, not a zero", () => {
      // The quiet failure this guards: a missing total read as 0 makes every
      // list look empty and the engine look finished.
      assert.ok(totallessError, "a response without a total must not resolve");
      assert.match(totallessError.message, /no _metadata\.total/);
    });
  }

  check("the agent-side and pond-side halves are told apart", () => {
    // Two queues, two sets of people working them. Only the agent side can be
    // swept — sweeping moves a lead INTO a pond, so a lead already in one has
    // nowhere to go. Reading a pair's sum as the target makes a correct filter
    // look far short of Battr and invites "fixing" it.
    for (const name of ["❗Active Leads - Ponds", "🏹 Zillow Important - Ponds", "‼️ YLOPO IMPORTANT - Ponds"]) {
      assert.ok(isPondSide(name), `${name} is the pond half`);
    }
    for (const name of ["❗Active Leads", "🏹 Zillow Important", "💛 Sphere & Past Clients"]) {
      assert.ok(!isPondSide(name), `${name} is the agent half`);
    }
    // "Fish the Pond" is a COLLECTION name, not a list suffix — it must not be
    // mistaken for the pond half of some pair.
    assert.ok(!isPondSide("Fish the Pond"), "a collection called Fish the Pond is not a -Ponds list");

    assert.equal(baseName("❗Active Leads"), baseName("❗Active Leads - Ponds"), "the halves pair up");
    assert.equal(normalize("❗Active Leads"), normalize("Active Leads"), "emoji are decoration, not identity");
  });

  check("every list the engine audits is agent-side", () => {
    // The invariant behind the split: our filters carry `notInAPond`, so the
    // engine never audits — and so can never sweep — a lead that is already in
    // a pond. If a list ever loses that condition, it starts auditing the queue
    // swept leads land in, and a lead could be swept twice.
    const audited = lists.filter((l) => l.is_active && l.audit_type === "contact_list");
    assert.ok(audited.length >= 6, "there should be lists to check");
    for (const list of audited) {
      const conditions = (list.list_filters?.groups ?? []).flat();
      const excludesPonds = conditions.some((c) => /pond/i.test(String(c.field ?? "")));
      assert.ok(excludesPonds, `${list.name} must exclude leads already in a pond`);
      assert.ok(!isPondSide(list.name), `${list.name} must not be a pond-side list`);
    }
  });

  check("the smart list probe cannot write to Follow Up Boss", () => {
    const src = readFileSync(join(HERE, "smartlists.mjs"), "utf8");
    assert.match(src, /new FubClient\(process\.env\.FUB_API_KEY, \{ dry: true \}\)/, "dry mode, explicitly");
    for (const write of ["\\.assign\\(", "\\.note\\(", "\\.updateFields\\(", "\\.addTag\\("]) {
      assert.ok(!new RegExp(write).test(src), `a probe must not call ${write}`);
    }
  });

  check("the smart list probe keeps client PII out of the CI log", () => {
    // Its output goes into a GitHub Actions summary that is readable by anyone
    // with repo access. List names are Mike's configuration; lead names, emails
    // and phone numbers are clients'.
    const src = readFileSync(join(HERE, "smartlists.mjs"), "utf8");
    for (const field of ["emails", "phones", "addresses", "firstName", "lastName"]) {
      assert.ok(!new RegExp(`\\b${field}\\b`).test(src), `${field} must never reach the log`);
    }
    // It prints per-field DATE COVERAGE — counts and the newest timestamp — and
    // never a field's value for an identified person.
    assert.ok(!/console\.log\([^)]*p\[key\]/.test(src), "a raw field value must not be printed");
  });
})();

// ─── The paused-agent exclusion, which protected nobody for weeks ──────────
//
// Battr's rule screen reads "Agent's Assigned FUB Teams DOES NOT CONTAIN ANY
// [Battr Paused]". We modelled it against `person.assignedUserGroupIds ??
// person.groupIds`; FUB returns neither, so the field was [] on every lead and
// "not in that group" was true for everyone. These checks are the guard.

await (async () => {
  const { resolvePausedOwners, PAUSED_GROUP_MARKER } = await import("./paused.mjs");

  /** A stand-in for FubClient carrying only what the resolver touches. */
  const fakeFub = (teams) => ({ teams: async () => (typeof teams === "function" ? teams() : teams) });

  const twoTeamsSameName = await resolvePausedOwners(
    fakeFub([
      { id: 1, name: "Battr Paused", users: [{ id: 11 }, { id: 12 }] },
      { id: 2, name: "battr paused", users: [{ id: 13 }] },
      { id: 3, name: "The Roland Team", users: [{ id: 99 }] },
    ]),
    ["Battr Paused"]
  );

  check("every team of that name is unioned, not just the first", () => {
    // This account really does carry two teams named "The Roland Team". Taking
    // the first match would silently drop half a roster, and the agents it
    // dropped would be the ones who look protected on the rule screen.
    assert.deepEqual([...twoTeamsSameName.userIds].sort((a, b) => a - b), [11, 12, 13]);
    assert.ok(twoTeamsSameName.enforceable);
    assert.deepEqual(twoTeamsSameName.missing, []);
    assert.ok(!twoTeamsSameName.userIds.has(99), "a different team's members are not paused");
  });

  const typo = await resolvePausedOwners(fakeFub([{ id: 1, name: "Battr Paused", users: [{ id: 11 }] }]), ["Batter Paused"]);

  check("a team name matching nothing is reported, not read as an empty team", () => {
    // The whole failure mode in one line: a typo and a genuinely empty team
    // both protect zero leads, but only one of them is a defect, and the run
    // has to be able to say which.
    assert.equal(typo.enforceable, false);
    assert.deepEqual(typo.missing, ["Batter Paused"]);
    assert.equal(typo.userIds.size, 0);
  });

  const emptyTeam = await resolvePausedOwners(fakeFub([{ id: 1, name: "Battr Paused", users: [] }]), ["Battr Paused"]);

  check("an empty paused team is enforceable, just unused", () => {
    // Kate Frihse was taken off the team on 7 Sep, leaving only Mike — who is
    // already exempt by name. So this is today's real state, and it must not
    // read as a broken rule.
    assert.equal(emptyTeam.enforceable, true, "the team exists, so the rule can fire");
    assert.equal(emptyTeam.userIds.size, 0, "it just holds nobody");
    assert.deepEqual(emptyTeam.missing, []);
  });

  const unreadable = await resolvePausedOwners(
    { teams: async () => { throw new Error("FUB GET /teams → 403: forbidden"); } },
    ["Battr Paused"],
    () => {}
  );

  check("an unreadable roster fails closed, loudly", () => {
    assert.equal(unreadable.enforceable, false);
    assert.deepEqual(unreadable.missing, ["Battr Paused"]);
  });

  check("the marker lands on a paused agent's leads and nobody else's", () => {
    const pausedOwnerIds = new Set([11]);
    const held = normalizeContact(
      { id: 900, stage: "Lead", created: daysAgo(400), assignedUserId: 11, tags: [] },
      { lastOutbound: 0 },
      {},
      { pausedOwnerIds }
    );
    const ordinary = normalizeContact(
      { id: 901, stage: "Lead", created: daysAgo(400), assignedUserId: 22, tags: [] },
      { lastOutbound: 0 },
      {},
      { pausedOwnerIds }
    );
    assert.deepEqual(held.owner_group_ids, [PAUSED_GROUP_MARKER], "the pasted rule JSON matches without being rewritten");
    assert.deepEqual(ordinary.owner_group_ids, [], "and it does not spray onto everyone");
  });

  check("with no roster resolved, the exclusion still protects nobody", () => {
    // The negative control. If this ever passes an empty set and still finds a
    // marked lead, the marker is coming from somewhere it should not.
    const c = normalizeContact(
      { id: 902, stage: "Lead", created: daysAgo(400), assignedUserId: 11, tags: [] },
      { lastOutbound: 0 },
      {},
      { pausedOwnerIds: new Set() }
    );
    assert.deepEqual(c.owner_group_ids, []);
  });

  check("the exclusion is driven by a team NAME, not a Battr-internal id", () => {
    // 52555 is a Battr id no FUB endpoint returns. Keeping it as the marker is
    // deliberate — the rule JSON is pasted verbatim from Battr's screen — but
    // nothing may look it up against Follow Up Boss.
    assert.ok(Array.isArray(rules.excludeOwnerTeamNames), "the team names are the configuration surface");
    assert.ok(rules.excludeOwnerTeamNames.length > 0, "and at least one team must be named");
    assert.equal(PAUSED_GROUP_MARKER, rules.excludeOwnerGroupIds[0], "the marker must match the pasted rule");

    const src = readFileSync(join(ROOT, "scripts", "battr-audit.mjs"), "utf8");
    assert.match(src, /resolvePausedOwners\(fub, rules\.excludeOwnerTeamNames/, "resolved from the roster, once per run");
    // Resolving per lead would be 54,000 calls to /teams.
    assert.ok(
      src.indexOf("resolvePausedOwners(fub") < src.indexOf("people.map((p) =>"),
      "the roster is resolved before the population is normalized, not inside the loop"
    );
  });
})();

// ─── The transcription record, which is only as good as its freshness ──────

await (async () => {
  const observed = await import("./observed.mjs");
  const nights = Object.entries(observed)
    .filter(([name, v]) => /^SEP_\d+$/.test(name) && v && typeof v === "object" && v.date)
    .map(([, v]) => v);

  check("every sweep is accounted for by a destination", () => {
    // If the pond breakdown does not add up to the records moved, a sweep went
    // somewhere nobody wrote down — and pond routing is reconstructed from
    // exactly these tallies.
    let checked = 0;
    for (const night of nights) {
      if (!night.assignmentTargets || night.records_moved === undefined) continue;
      const routed = Object.values(night.assignmentTargets)
        .flatMap((byName) => Object.values(byName))
        .reduce((a, b) => a + b, 0);
      assert.equal(routed, night.records_moved, `${night.date}: ${routed} routed vs ${night.records_moved} moved`);
      checked++;
    }
    assert.ok(checked >= 3, `only ${checked} nights carry a pond breakdown`);
  });

  check("the timeline agrees with the night it was taken from", () => {
    // Two places hold the same numbers; a typo in one is invisible until
    // something reconciles against the wrong copy.
    const byDate = new Map(nights.map((n) => [n.date, n]));
    let matched = 0;
    for (const row of observed.TIMELINE) {
      const night = byDate.get(row.date);
      if (!night) continue;
      assert.equal(row.total, night.total, `${row.date} total`);
      assert.equal(row.at_risk, night.at_risk, `${row.date} at risk`);
      if (night.neglected === undefined) {
        // A night with no Neglected email recorded nothing, which is NOT the
        // same claim as "nothing was swept". Saturday and Sunday are not sweep
        // days, so Battr sends no such email at all — the timeline's 0 means
        // nothing moved, and the observation's silence means nobody was told.
        // Collapsing the two would turn "we did not look" into "we looked and
        // it was empty".
        assert.equal(night.neglected_email_sent, false, `${row.date} has no neglected count and no reason given`);
        assert.equal(row.neglected, 0, `${row.date}: no sweep email means nothing moved`);
      } else {
        assert.equal(row.neglected, night.neglected, `${row.date} neglected`);
      }
      matched++;
    }
    assert.ok(matched >= 5, `only ${matched} timeline rows could be cross-checked`);
  });

  check("the comparison file agrees with the nights we recorded", () => {
    // The stale-baseline bug: the drift table compared 18 Sep against Battr's
    // 15 Sep total of 880 and printed −8.1%, because 880 was the newest row
    // anyone had transcribed. Battr's actual 18 Sep total was 790 and the real
    // drift was +2.4%. The engine was never short; the baseline was three days
    // old. This guards the copy that the report reads.
    const rows = readFileSync(join(ROOT, "battr-logs", "comparison.csv"), "utf8")
      .split("\n")
      .slice(1)
      .filter(Boolean)
      .map((line) => line.split(","))
      .filter((cells) => cells[1] === "battr" && cells[2] === "0");

    const byDate = new Map(nights.map((n) => [n.date, n]));
    let matched = 0;
    for (const cells of rows) {
      const night = byDate.get(cells[0]);
      if (!night) continue;
      assert.equal(Number(cells[4]), night.total, `${cells[0]} total in comparison.csv`);
      assert.equal(Number(cells[6]), night.at_risk, `${cells[0]} at risk in comparison.csv`);
      if (night.neglected !== undefined) {
        assert.equal(Number(cells[7]), night.neglected, `${cells[0]} neglected in comparison.csv`);
      }
      matched++;
    }
    assert.ok(matched >= 2, `only ${matched} Battr rows could be cross-checked against an observation`);
  });

  check("the warned cohort is followed honestly", () => {
    // The recovery figure — four of eight warned leads acted on within two
    // days — is the single most useful number these emails have yielded, and
    // it is also the easiest to overstate. These assertions are what keep it
    // from quietly becoming a better story than the evidence supports.
    const warned = observed.SEP_20.warnedOn18Sep;
    const still = observed.SEP_20.stillAtRiskOn20Sep;
    const left = observed.SEP_20.leftTierWithoutSweep;

    assert.equal(warned.length, observed.SEP_18.at_risk_new_notes, "the cohort is exactly that night's new warnings");
    assert.equal(new Set(warned).size, warned.length, "no lead counted twice");
    assert.deepEqual(
      [...still, ...left].sort((a, b) => a - b),
      [...warned].sort((a, b) => a - b),
      "every warned lead is accounted for as either still at risk or gone"
    );
    assert.equal(still.filter((id) => left.includes(id)).length, 0, "a lead cannot be in both");

    // The load-bearing claim: they left WITHOUT being swept.
    //
    // The first version of this checked only SEP_18's sweep list, and passed
    // while the claim was wrong. Lead 101122 was swept four nights later, on
    // 22 Sep, still carrying its 18 Sep stamp — it had aged from at-risk into
    // neglected and waited out three non-sweep days. A cohort claim has to be
    // checked against EVERY sweep we know about, not the one night it was
    // written on, or it only ever confirms itself.
    const everSwept = new Map();
    for (const night of nights) {
      for (const id of night.sweptIds ?? []) if (!everSwept.has(id)) everSwept.set(id, night.date);
    }
    const laterSwept = new Set(observed.SEP_20.laterSwept ?? []);
    for (const id of left) {
      if (everSwept.has(id)) {
        assert.ok(
          laterSwept.has(id),
          `${id} was swept on ${everSwept.get(id)} but is not recorded in SEP_20.laterSwept — ` +
            "the recovery figure is counting a lead that aged through instead"
        );
      }
    }

    // And the headline must move when the evidence does.
    assert.equal(
      observed.SEP_20.recoveredUpperBound,
      left.length - laterSwept.size,
      "the recovery bound must exclude every lead later found in a sweep list"
    );
    assert.ok(/aged past|neglected tier/i.test(observed.SEP_20.leftTierReading), "and ageing out must be one of the readings");

    for (const night of nights) {
      if (night.sweptIds === undefined || night.records_moved === undefined) continue;
      assert.equal(night.sweptIds.length, night.records_moved, `${night.date}: the sweep list is complete`);
    }

    // And the alternative reading must stay written down. A measurement that
    // records only its flattering interpretation is not a measurement.
    assert.match(observed.SEP_20.leftTierReading, /stage change|cannot distinguish/i);
  });

  check("Money Time is a destination, not an overflow", () => {
    // Sweeps stayed far below maxSweepsPerPond on every night we have, yet
    // Money Time still took leads. The overflow model cannot explain that.
    let checked = 0;
    for (const night of nights) {
      const { assignmentTargets, moneyTimeIds, sweptIds } = night;
      if (!assignmentTargets?.Pond?.["Money Time"]) continue;
      // Earlier nights were transcribed as tallies only, before per-lead ids
      // were worth keeping. Their cap assertion still holds; the id crosscheck
      // simply has nothing to check.
      if (!moneyTimeIds || !sweptIds) {
        assert.ok(
          Object.values(assignmentTargets.Pond).reduce((a, b) => a + b, 0) < rules.maxSweepsPerPond,
          `${night.date}: sweeps stayed under the ${rules.maxSweepsPerPond} cap`
        );
        continue;
      }
      assert.equal(moneyTimeIds.length, assignmentTargets.Pond["Money Time"], `${night.date}: ids match the tally`);
      assert.ok(moneyTimeIds.every((id) => sweptIds.includes(id)), `${night.date}: every Money Time lead was swept`);
      assert.ok(
        sweptIds.length < rules.maxSweepsPerPond,
        `${night.date}: ${sweptIds.length} sweeps is below the ${rules.maxSweepsPerPond} cap, so nothing overflowed`
      );
      checked++;
    }
    assert.ok(checked >= 2, `only ${checked} nights sent anything to Money Time`);
  });

  check("pond routing is not explained by lead source", () => {
    // Proposed 20 Sep from a single night — direct and organic to Money Time,
    // portals to Shark Tank — and refuted on 22 Sep, when Money Time took a
    // Zillow Preferred lead on a night Shark Tank took Zillow Preferred too.
    //
    // Nothing was implemented on the hypothesis, which is the only reason it
    // cost a comment rather than a rollback. This check exists so the idea
    // cannot quietly return: pond routing waits on Battr's rule screen.
    assert.equal(observed.SEP_22.pondRoutingBySourceRefuted, true);
    assert.equal(observed.SEP_22.sharkTankWasPortalOnly, false, "the 18 Sep pattern did not hold");
    assert.ok(
      observed.SEP_22.moneyTimeSources.some((src) => /zillow/i.test(src)),
      "a portal source reached Money Time, which is what breaks the rule"
    );

    // And the config must still route by name, not by anything inferred.
    const src = readFileSync(join(HERE, "rules.mjs"), "utf8");
    assert.match(src, /sweepPond: "Shark Tank"/);
    assert.ok(!/moneyTimeSources|routeBySource/.test(src), "no source-based routing may have been wired in");
  });

  check("Battr's audit list is not pinned at its September peak", () => {
    // 880 was a single Tuesday, not a ceiling. Anything that treats it as the
    // target reads a shrinking list as our engine falling behind.
    const latest = observed.TIMELINE[observed.TIMELINE.length - 1];
    const peak = Math.max(...observed.TIMELINE.map((r) => r.total));
    assert.ok(latest.total < peak, "the most recent night is below the peak, so the peak is not the target");

    // Ordering, not a pinned date. The first version of this check asserted the
    // last row was 2026-09-18 and failed the moment the next night was
    // transcribed — a test that has to be edited every time the data it guards
    // is updated trains people to edit it without reading it.
    const dates = observed.TIMELINE.map((r) => r.date);
    assert.deepEqual(dates, [...dates].sort(), "the timeline must be in date order");
    const newestNight = nights.map((n) => n.date).sort().pop();
    assert.ok(
      latest.date >= newestNight,
      `the timeline ends at ${latest.date} but ${newestNight} has been observed — transcribe it or the drift table compares against a stale row`
    );
  });
})();

// ─── A drift figure is only a disagreement when both sides are the same night ──

await (async () => {
  const { drift } = await import("./compare.mjs");

  const row = (date, source, total) => ({ date, source, listId: 0, listName: "⭐️ Team Leads (combined)", total });

  check("a drift spanning days is marked as not comparable", () => {
    // The real case, with the real numbers. On 20 Sep the report printed −7.8%
    // for the combined list and it read as the engine falling behind. It was
    // our 20 Sep count against Battr's 15 Sep count, and Battr's own list had
    // gone 880 → 777 in between. The engine had not moved; the baseline had.
    const [d] = drift([row("2026-09-15", "battr", 880), row("2026-09-20", "ours", 811)]);
    assert.equal(d.staleDays, 5);
    assert.equal(d.comparable, false, "five days apart is not a like-for-like comparison");
    assert.ok(d.driftPct < -7 && d.driftPct > -8, `expected about −7.8%, got ${d.driftPct.toFixed(1)}%`);
  });

  check("the same night reads as a real disagreement", () => {
    const [d] = drift([row("2026-09-20", "battr", 777), row("2026-09-20", "ours", 811)]);
    assert.equal(d.staleDays, 0);
    assert.equal(d.comparable, true);
    assert.ok(d.driftPct > 4 && d.driftPct < 5, `expected about +4.4%, got ${d.driftPct.toFixed(1)}%`);
  });

  check("one night either way still counts as comparable", () => {
    // The two systems run hours apart and roll the date differently — Battr
    // stamps the run at ~02:00 UTC, which is the previous evening in Las Vegas.
    // Demanding an exact date match would mark almost every honest comparison
    // stale and train people to ignore the marker.
    const [d] = drift([row("2026-09-19", "battr", 780), row("2026-09-20", "ours", 811)]);
    assert.equal(d.comparable, true);
  });

  check("the report marks a stale comparison where the number is", () => {
    // The footnote explaining stale rows was already in the report on 20 Sep,
    // under the table, and the −7.8% was still read as a regression. A caveat
    // that sits below the number it qualifies gets read after the conclusion
    // has been drawn.
    const src = readFileSync(join(ROOT, "scripts", "battr-audit.mjs"), "utf8");
    assert.match(src, /d\.comparable \? d\.battrDate/, "the row itself must show the staleness");
    assert.match(src, /rows compare against a Battr count from a different day/, "and the block must say how many");
    assert.ok(
      src.indexOf("rows compare against a Battr count from a different day") <
        src.indexOf("Worst drift first."),
      "the warning must come before the old footnote, not after it"
    );
  });
})();

// ─── Battr's own exclusion list, no longer reverse-engineered ──────────────

check("every source Battr excludes is excluded here", () => {
  // Transcribed 23 Sep 2026 from the "Lead Sources With Battr Action
  // Exclusions" page of Battr's playbook, which is generated from the live
  // configuration. Pinned as data so a future edit to sources.mjs has to
  // disagree with Battr explicitly rather than by omission.
  const BATTR_EXCLUDES = [
    "<unspecified>", "Import", "Imported", "Lender", "Mojo", "Mojo FSBO", "my +plus leads",
    "Open House", "Open House (Ylopo)", "Recruiting", "Redx", "Referral",
    "Schneider Branded Website", "Schneider Company", "Schneider Facebook", "Schneider Google LSA",
    "Schneider Lender", "Schneider Open House", "Schneider Open House (Ylopo)", "Schneider PPC",
    "Schneider Real Geeks", "Schneider Realtor.com", "Schneider Unspecified", "Schneider Ylopo",
    "Schneider Ylopo Seller", "Schneider zBuyer", "Schneider Zillow", "SOI", "Sphere", "Steve Hawks",
  ];
  // Two of them we deliberately DO sweep, on Mike's instruction of 23 Sep.
  // Listed by name so the divergence is a decision someone made, not a gap
  // someone left — and so that reverting it is one line, not an archaeology
  // exercise.
  const SWEPT_ANYWAY = ["my +plus leads", "Steve Hawks"];

  for (const source of BATTR_EXCLUDES) {
    if (SWEPT_ANYWAY.includes(source)) {
      assert.equal(isSourceAudited(source), true, `${source} is swept by our choice, against Battr's config`);
      continue;
    }
    assert.equal(bucketForSource(source), 82, `${source} must map to the never-swept bucket`);
    assert.equal(isSourceAudited(source), false, `${source} must not be audited`);
  }

  // And the divergence must be stated where the decision lives.
  const src = readFileSync(join(HERE, "sources.mjs"), "utf8");
  assert.match(src, /DELIBERATE DIVERGENCE FROM BATTR/, "a chosen difference must say it is chosen");
  assert.match(src, /35 of 55/, "and must carry the size of it, or it reads as a detail");
});

check("our neglected count runs high against Battr, and on purpose", () => {
  // `my +plus leads` and `Steve Hawks` are on Battr's exclusion list and we
  // sweep them anyway. That is a decision, not a defect, and it means the one
  // number this project is judged on — neglected — is expected to sit ABOVE
  // Battr's rather than converge on it.
  //
  // Worth pinning: the next person to see our 17 against Battr's 16 and go
  // hunting for the extra lead should find this first.
  for (const source of ["my +plus leads", "Steve Hawks"]) {
    assert.equal(isSourceAudited(source), true, `${source} is swept on Mike's instruction`);
    assert.notEqual(bucketForSource(source), 82, `${source} must not be in the never-swept bucket`);
  }
});

check("protecting a source by accident is not the same as protecting it", () => {
  // The fifteen "Schneider …" sources were excluded only because nobody had
  // named them, via unmappedPolicy: "exclude". That is protection by accident,
  // and an edit to the policy would have silently removed it from all fifteen
  // at once. They are now named.
  const src = readFileSync(join(HERE, "sources.mjs"), "utf8");
  for (const source of ["Schneider Zillow", "Schneider PPC", "Schneider Realtor.com"]) {
    assert.ok(src.includes(`"${source}": 82`), `${source} must be listed explicitly, not left to the fallback`);
  }
  // And the fallback stays, for the source nobody has seen yet.
  assert.equal(unmappedPolicy, "exclude", "an unknown source is still never swept");
});

check("the sweeping sources are still swept", () => {
  // The guard on the other side: this change must not quietly widen the
  // exclusion list into the portals the audit exists to police.
  for (const source of ["Zillow Preferred", "Ylopo", "zbuyer.com", "Google PPC", "TheRolandTeam.com"]) {
    assert.equal(isSourceAudited(source), true, `${source} must still be audited`);
  }
});

// ─── What counts as working a lead, per Battr's playbook ───────────────────

await (async () => {
  const { emailOrigin, foldEmailTouches, describeEmailOrigin, profileTouchAt, STAGE_UPDATED_FIELDS } =
    await import("./communication.mjs");

  const when = (days) => new Date(Date.now() - days * DAY_MS).toISOString();

  check("an action-plan email does not count as working the lead", () => {
    // The whole reason email was excluded for three weeks: a FUB batch send is
    // one click for five hundred leads. Battr's line is manual vs automated,
    // not email vs no email — and an automated send still carries the agent's
    // user id, so "has a userId" alone cannot mean hand-written.
    assert.equal(emailOrigin({ userId: 7, actionPlanId: 22 }), "automated", "automation wins over a sender id");
    assert.equal(emailOrigin({ userId: 7, campaignOrigin: "drip" }), "automated");
    assert.equal(emailOrigin({ emailTemplateId: 3 }), "automated");
    assert.equal(emailOrigin({ userId: 7 }), "manual", "an agent typed this one");
    assert.equal(emailOrigin({}), "unknown", "and an unreadable row is never guessed at");
    assert.equal(emailOrigin({ userId: null, actionPlanId: "" }), "unknown", "empty is not present");
  });

  check("only manual email moves the clock, and only forward", () => {
    const index = new Map();
    const tally = foldEmailTouches(index, [
      { personId: 1, created: when(2), userId: 9 },                    // manual, 2 days ago
      { personId: 1, created: when(0), actionPlanId: 4, userId: 9 },   // automated, today
      { personId: 2, created: when(1) },                               // unknown
    ]);
    assert.deepEqual(tally, { manual: 1, automated: 1, unknown: 1, skipped: 0 });

    // Lead 1's clock reads the MANUAL email, not the newer automated one.
    const lead1 = index.get(1);
    const age = Math.round((Date.now() - lead1.lastOutbound) / DAY_MS);
    assert.equal(age, 2, "the blast must not reset the clock to today");
    assert.ok(!index.has(2), "an undetermined row touches nothing");
  });

  check("the person id comes from the query, not from hoping the row repeats it", () => {
    // The 24 Sep silent no-op. The report read "0 manual, 0 automated, 0
    // undetermined" and the very next line listed four origin fields found on
    // the sample — rows were read, and every one was dropped for lacking a
    // personId that the caller already knew, because it had just asked
    // /emails?personId=N for them.
    //
    // Zeroes that mean "nobody emailed anyone" and zeroes that mean "we threw
    // it all away" look identical in a report. That is the failure, not the
    // missing field.
    const index = new Map();
    const rows = [{ created: when(1), userId: 9 }, { created: when(3), actionPlanId: 2 }];

    const blind = foldEmailTouches(new Map(), rows);
    assert.deepEqual(blind, { manual: 0, automated: 0, unknown: 0, skipped: 2 }, "without the id, everything is skipped");

    const told = foldEmailTouches(index, rows, { personId: 42 });
    assert.equal(told.manual, 1);
    assert.equal(told.automated, 1);
    assert.equal(told.skipped, 0);
    assert.ok(index.get(42).lastOutbound > 0, "and the touch lands on the lead we asked about");
  });

  check("a timestamp under another name is still a timestamp", () => {
    // FUB is not consistent about this key across endpoints, and a missing one
    // fails exactly as quietly as a missing id.
    for (const key of ["created", "createdAt", "sent", "sentAt", "date"]) {
      const t = foldEmailTouches(new Map(), [{ [key]: when(1), userId: 9 }], { personId: 7 });
      assert.equal(t.manual, 1, `${key} must be recognised`);
      assert.equal(t.skipped, 0);
    }
    const none = foldEmailTouches(new Map(), [{ userId: 9 }], { personId: 7 });
    assert.equal(none.skipped, 1, "and a row with no timestamp at all is counted as skipped, not ignored");
  });

  check("rows read but none usable is reported as a defect, not an empty inbox", () => {
    const src = readFileSync(join(ROOT, "scripts", "battr-audit.mjs"), "utf8");
    assert.match(src, /tally\.rows && tally\.manual \+ tally\.automated \+ tally\.unknown === 0/, "the case must be detected");
    assert.match(src, /row-shape problem, not an empty inbox/, "and named for what it is");
    assert.match(src, /of \$\{emailBackfill\.rows\} row\(s\) read/, "and the report must show how many rows were read");
  });

  check("folding email is monotonic, like every other channel", () => {
    // The property that makes a backfill safe to run before the sweep decision:
    // it can move a lead toward compliant and never toward neglected.
    const index = new Map([[1, { lastOutbound: Date.parse(when(1)), lastInbound: 0 }]]);
    const beforeMs = index.get(1).lastOutbound;
    foldEmailTouches(index, [{ personId: 1, created: when(30), userId: 9 }]);
    assert.equal(index.get(1).lastOutbound, beforeMs, "an older email must not move last-touch backwards");
  });

  check("an inbound email is a reply, not outreach", () => {
    const index = new Map();
    foldEmailTouches(index, [{ personId: 5, created: when(1), userId: 9, isIncoming: true }]);
    assert.equal(index.get(5).lastOutbound, 0, "the agent did not do this");
    assert.ok(index.get(5).lastInbound > 0, "but the lead is alive and it counts");
  });

  check("the origin diagnostic reports field names and counts, never content", () => {
    const d = describeEmailOrigin([{ userId: 1, subject: "x" }, { actionPlanId: 2 }, {}]);
    assert.equal(d.rows, 3);
    assert.deepEqual(d.fields, { actionPlanId: 1, userId: 1 });
    const src = readFileSync(join(HERE, "communication.mjs"), "utf8");
    assert.ok(!/row\.subject|row\.body|row\.to\b/.test(src), "no message content may reach the diagnostic");
  });

  check("a stage or timeframe update is working the lead", () => {
    // Battr counts both. Neither is a message, so neither appears in any
    // communication endpoint — they are timestamps on the person record.
    assert.ok(profileTouchAt({ stageUpdated: when(1) }, STAGE_UPDATED_FIELDS) > 0);
    assert.equal(profileTouchAt({ stageUpdated: "not a date" }, STAGE_UPDATED_FIELDS), null);
    assert.equal(profileTouchAt({}, STAGE_UPDATED_FIELDS), null, "absent is null, not zero");

    // And it reaches the classifier: a lead with no calls and no texts, whose
    // agent advanced the stage yesterday, is not neglected.
    const advanced = normalizeContact(
      { id: 700, stage: "Spoke with Customer", created: daysAgo(400), assignedUserId: 5, tags: [], stageUpdated: when(1) },
      { lastOutbound: 0, lastInbound: 0 }
    );
    assert.ok(advanced.last_communication_at, "the stage advance is the touch");
    const untouched = normalizeContact(
      { id: 701, stage: "Spoke with Customer", created: daysAgo(400), assignedUserId: 5, tags: [] },
      { lastOutbound: 0, lastInbound: 0 }
    );
    assert.equal(untouched.last_communication_at, null, "and a lead with neither is still untouched");
  });

  check("an email we cannot classify holds THAT lead as unverified rather than picking a side", () => {
    // The one genuinely dangerous outcome. Counting an unreadable row reopens the
    // batch-email hole; ignoring it takes a lead the agent wrote to. The engine does
    // neither: the lead whose email origin cannot be read is HELD — status
    // "unverified", listed with the reason, never nudged or swept. (It used to mark the
    // whole night incomplete; one such email then held every lead.)
    const src = readFileSync(join(ROOT, "scripts", "battr-audit.mjs"), "utf8");
    assert.match(src, /if \(t\.unknown\) why\.push\(/, "an undetermined origin must be acted on");
    assert.match(src, /could not be told manual from automated/, "and say what could not be read");
    assert.match(src, /status: "unverified"/, "by holding the lead");
    // A row-shape problem is different: it hits every lead, so it still holds the night.
    assert.match(src, /every one lacked a person id or a/, "systemic row-shape failures still hold everything");
  });

  check("the policy reversal is written down where the policy lives", () => {
    // Email was excluded here from day one for a stated reason. Reversing that
    // silently would leave the next person unable to tell a decision from a
    // drift.
    const src = readFileSync(join(HERE, "rules.mjs"), "utf8");
    assert.equal(rules.emailCountsAsTouch, true);
    assert.equal(rules.stageOrTimeframeUpdateCountsAsTouch, true);
    const block = src.slice(src.indexOf("emailCountsAsTouch") - 2000, src.indexOf("emailCountsAsTouch"));
    assert.match(block, /Automated emails do NOT count/, "it must quote the rule it now follows");
    assert.match(block, /281 at risk against Battr's 15/, "and carry what the old policy cost");
  });
})();

check("the email origin finding reaches the report, not the run log", () => {
  // The whole point of the email pass is to learn which field Follow Up Boss
  // uses to mark a message as machine-sent. On the night it shipped, that
  // answer went to stderr — the fourth time on this project a load-bearing
  // number has gone somewhere nobody reads, after the owner-group warning, the
  // At Risk Since stamp and the paused-agent count.
  const src = readFileSync(join(ROOT, "scripts", "battr-audit.mjs"), "utf8");
  assert.match(src, /passedOver, emailBackfill, forcedDry \}\)/, "the tally must be handed to the report");
  assert.match(src, /emailBackfill = null, forcedDry = false \}\) \{/, "and the report must accept it");
  assert.match(src, /Email counted as work/, "and print it");
  assert.match(src, /origin fields present on the sample/, "with the field names, which is the finding");
  assert.match(src, /none — FUB marks these rows no way we can read/, "including the answer that no field exists");

  // It belongs with the counts it changed, above the paused-agent line, not
  // appended somewhere after the reader has moved on.
  assert.ok(
    src.indexOf("Email counted as work") < src.indexOf("Paused agents:"),
    "it sits with the Summary counts"
  );
});

check("the email tally says what it moved, not just what it read", () => {
  // "1311 manual, 6746 automated" is the finding; "at risk 204 -> 161" is the
  // consequence, and it is the next question anyone reads the first line and
  // asks. Both belong on the page.
  const src = readFileSync(join(ROOT, "scripts", "battr-audit.mjs"), "utf8");
  assert.match(src, /it moved at risk \$\{before\.atRisk\} → \$\{after\.atRisk\}/);
  assert.ok(
    src.indexOf("it moved at risk") > src.indexOf("Email counted as work"),
    "the effect reads under the tally that caused it"
  );
});

check("most email in this database is machine-sent, which is why the line exists", () => {
  // 25 Sep, the first clean read: 6,746 of 8,057 emails on the actionable
  // shortlist were automated. Had this engine simply started counting "email",
  // those blasts would have marked their leads as worked — the exact objection
  // that kept email out of the touch index for three weeks.
  //
  // Pinned as data because it is the evidence for a policy, and a policy whose
  // evidence lives only in a chat message gets re-argued.
  const { email, automatedSharePct, at_risk, atRiskBeforeEmailPass } = OURS_SEP_25;
  assert.equal(email.manual + email.automated + email.undetermined, email.rows, "every row is accounted for");
  assert.equal(email.undetermined, 0, "nothing was guessed at");
  assert.equal(email.unusable, 0, "and nothing was silently dropped — the 24 Sep fault");
  assert.ok(automatedSharePct > 80, `${automatedSharePct}% automated — a blanket email rule would be worthless`);
  assert.ok(at_risk < atRiskBeforeEmailPass, "counting manual work must reduce who looks neglected");
});

check("the 24 Sep collapse was not a reconfiguration", () => {
  // A list that is reconfigured stays reconfigured. This one halved for one
  // night and came back to 769 — three above where it started. That rules out
  // the explanation everyone reaches for first, and it is the reason the
  // discontinuity exemption on 24 Sep is recorded as unexplained rather than
  // as "they changed the rules".
  assert.equal(SEP_24.total, 430);
  assert.equal(SEP_25.recoveredFrom, 430);
  assert.ok(SEP_25.total > SEP_24.total * 1.7, "the list came back, so nothing was permanently narrowed");
  assert.ok(Math.abs(SEP_25.total - 766) < 20, "and it came back to roughly where it was on 23 Sep");
});

check("the state Battr owns is the state that went missing", () => {
  // Of seven leads Battr itself warned on 23 Sep, four report `Previous
  // Status: None` on 25 Sep and two report `At Risk`. Partial, not uniform —
  // a reset would have taken all of them.
  //
  // The split runs along ownership. `At Risk Since` is a custom field on the
  // FUB contact and survived on every lead. `Previous Status` is Battr's own
  // and is gone on two thirds.
  assert.ok(SEP_25.previousStatusLost.length > SEP_25.previousStatusKept.length, "most lost it");
  assert.equal(SEP_25.stateLossPartial, true, "partial loss, not a clean reset");
  assert.equal(
    new Set([...SEP_25.previousStatusLost, ...SEP_25.previousStatusKept]).size,
    SEP_25.previousStatusLost.length + SEP_25.previousStatusKept.length,
    "no lead is counted in both"
  );

  // Why this engine would have come through it: the interlock reads the stamp
  // off the FUB contact rather than keeping its own copy. If that ever changes
  // to a local store, this check is where the cost shows up.
  const src = readFileSync(join(HERE, "contact.mjs"), "utf8");
  assert.match(src, /const rawStamp = person\[atRiskSinceKey\] \|\| person\[lastNudgedKey\] \|\| null;/, "the warning stamp is read from FUB, not held here");
});


// ─── Battr-layout stage emails ────────────────────────────────────────────────
{
  const E = await import("./battr-emails.mjs");
  const lead = (id, owner, source = "Zillow Preferred") => ({ id, name: `Lead ${id}`, owner, source });
  const stamps = new Map([[2, "2026-09-25"], [5, "2026-09-21"]]);
  const stampOf = (id) => stamps.get(id) ?? null;

  check("stage emails: subject and summary use Battr's own wording", () => {
    const rows = E.atRiskRows({ atRisk: [lead(1, "A"), lead(2, "B")], nudged: [lead(1, "A")], stampOf, dry: false, held: false });
    const m = E.renderAtRiskEmail({ audited: 768, rows, excluded: { bucket: 0, group: 0 }, dry: false });
    assert.equal(m.subject, "🥣 Success - 1 At Risk records processed from ⭐️ Team Leads (Nudges & Sweeps)");
    for (const line of [
      "Total records in audit:</strong> 768",
      "At Risk records:</strong> 2",
      "Already processed in previous audit:</strong> 1",
      "New notes created:</strong> 1",
      "Excluded due to lead bucket:</strong> 0",
      "Excluded due to agent group:</strong> 0",
      "Records to be Processed (showing first 2 of 2)",
      "Compliance Status:</strong> At Risk",
    ]) assert.ok(m.html.includes(line), `missing: ${line}`);
    assert.ok(m.text.includes(" * New notes created: 1"));
  });

  check("stage emails: at-risk rows match Battr's columns, new rows bold and first", () => {
    const rows = E.atRiskRows({ atRisk: [lead(2, "B"), lead(1, "A")], nudged: [lead(1, "A")], stampOf, dry: false, held: false });
    assert.deepEqual(rows.map((r) => r.id), [1, 2], "new first");
    assert.deepEqual(
      [rows[0].previousStatus, rows[0].atRiskSince, rows[0].action],
      ["compliant", "None", E.NOTE_CREATED]
    );
    assert.deepEqual(
      [rows[1].previousStatus, rows[1].atRiskSince, rows[1].action],
      ["At Risk", "2026-09-25", E.ALREADY_TAKEN]
    );
    const m = E.renderAtRiskEmail({ audited: 2, rows, excluded: { bucket: 0, group: 0 }, dry: false });
    const heads = [...m.html.matchAll(/<th[^>]*>([^<]+)<\/th>/g)].map((x) => x[1]);
    assert.deepEqual(heads, ["Name", "Owner", "Source", "FUB ID", "Status", "Previous Status", "At Risk Since", "Action Status"]);
    assert.ok(m.html.includes('href="https://therolandteam1.followupboss.com/2/people/view/1"'), "FUB ID links to the lead");
    assert.equal((m.html.match(/font-weight: bold;/g) ?? []).length, 1, "only the new row is bold");
  });

  check("stage emails: neglected rows carry pond and Battr's date format", () => {
    const swept = [{ personId: 5, pondName: "Shark Tank", atRiskSince: "2026-09-21" }];
    const heldBack = [{ ...lead(6, "C"), holdReason: "never warned — interlock held the sweep" }];
    const rows = E.neglectedRows({
      neglected: [lead(6, "C"), lead(5, "B")], swept, heldBack,
      pondOf: () => "Money Time", stampOf, dry: false, held: false,
    });
    assert.deepEqual(rows.map((r) => [r.id, r.targetName, r.atRiskSince, r.status]), [
      [5, "Shark Tank", "9/21/2026", E.SWEPT],
      [6, "Money Time", "None", "Not moved — never warned — interlock held the sweep"],
    ]);
    const m = E.renderNeglectedEmail({ audited: 769, rows, excluded: { bucket: 0, group: 0 }, dry: false });
    assert.equal(m.subject, "🥣 Success - 2 Neglected records processed from ⭐️ Team Leads (Nudges & Sweeps)");
    for (const line of ["Neglected records:</strong> 2", "Records moved:</strong> 1", "Records not moved:</strong> 1"])
      assert.ok(m.html.includes(line), `missing: ${line}`);
    const heads = [...m.html.matchAll(/<th[^>]*>([^<]+)<\/th>/g)].map((x) => x[1]);
    assert.deepEqual(heads, ["Name", "Owner", "Source", "FUB ID", "Assignment Target Type", "Assignment Target Name", "At Risk Since", "Status"]);
  });

  check("stage emails: a dry run never claims a write, and a held night says why", () => {
    const at = E.atRiskRows({ atRisk: [lead(1, "A")], nudged: [lead(1, "A")], stampOf, dry: true, held: false });
    const m = E.renderAtRiskEmail({ audited: 1, rows: at, excluded: { bucket: 0, group: 0 }, dry: true });
    assert.ok(m.subject.startsWith("🧪 Dry run - "), "dry run in the subject");
    assert.ok(!m.subject.includes("Success"), "a dry run is not reported as a success");
    assert.ok(!m.html.includes(E.NOTE_CREATED), "no 'Note created in FUB' on a night nothing was written");
    assert.ok(m.html.includes("nothing was written to Follow Up Boss"));

    const sw = E.neglectedRows({
      neglected: [lead(5, "B")], swept: [{ personId: 5, pondName: "Shark Tank" }], heldBack: [],
      pondOf: () => "Shark Tank", stampOf, dry: true, held: false,
    });
    const n = E.renderNeglectedEmail({ audited: 1, rows: sw, excluded: { bucket: 0, group: 0 }, dry: true });
    assert.ok(!n.html.includes(E.SWEPT), "no 'Successfully swept' on a dry run");

    const held = E.atRiskRows({ atRisk: [lead(1, "A")], nudged: [], stampOf, dry: true, held: true });
    const h = E.renderAtRiskEmail({ audited: 1, rows: held, excluded: { bucket: 0, group: 0 }, dry: true, heldReason: "sweepOnBackfilledTexts is off" });
    assert.match(h.html, /Held tonight:<\/strong> sweepOnBackfilledTexts is off/);
    assert.match(held[0].action, /held tonight/);
    assert.ok(h.html.includes("New notes held back:</strong> 1"), "held notes are counted, not dropped");
  });

  check("stage emails: lead names are escaped, and the engine hands them over", () => {
    const rows = E.atRiskRows({ atRisk: [{ id: 9, name: "<b>x</b> & co", owner: "A", source: "S" }], nudged: [], stampOf, dry: true, held: true });
    const m = E.renderAtRiskEmail({ audited: 1, rows, excluded: { bucket: 0, group: 0 }, dry: true });
    assert.ok(m.html.includes("&lt;b&gt;x&lt;/b&gt; &amp; co") && !m.html.includes("<b>x</b>"));
    assert.equal(E.usDate("2026-09-21"), "9/21/2026");
    assert.equal(E.isoDay("2026-09-25T00:00:00Z"), "2026-09-25");
    assert.deepEqual(
      E.exclusionCounts([
        { status: "excluded", reason: "protected source (Opcity)" },
        { status: "excluded", reason: "exempt agent (Adin Roland)" },
        { status: "at_risk" },
      ]),
      { bucket: 1, group: 1 }
    );
    const src = readFileSync(join(HERE, "..", "battr-audit.mjs"), "utf8");
    assert.match(src, /deliverReport\(markdown, \{ runId, dry, stageEmails \}\)/, "the engine sends them");
    assert.match(src, /stage email failed \(\$\{message\.subject\}\)/, "a failure logs the subject (a count), never a lead name");
  });
}


// ─── Why we flag more than Battr ──────────────────────────────────────────────
{
  const G = await import("./gap.mjs");
  const { lists: allLists } = await import("./lists.mjs");
  const { foldEmailTouches: fold } = await import("./communication.mjs");
  const NOW = Date.parse("2026-09-27T12:00:00Z");
  const ago = (d) => new Date(NOW - d * 86_400_000).toISOString();
  const warm = allLists.find((l) => l.name.includes("Warm Back Up"));

  check("gap: reads each list's own at-risk window off the rule JSON", () => {
    assert.equal(G.atRiskDaysOf(warm), rules.profile === "extended" ? 5 : 10);
    assert.equal(G.atRiskDaysOf(allLists.find((l) => l.name.includes("Hot Leads"))), 2);
    assert.equal(G.atRiskDaysOf(allLists.find((l) => l.name.includes("Quarterly"))), 93);
    assert.equal(G.atRiskDaysOf({}), null);
  });

  check("gap: every at-risk lead is tested against each explanation, inside its own window", () => {
    const rec = (id, owner, source = "Zillow Preferred") => ({ id, owner, source, status: "at_risk", source_list_ids: [warm.id] });
    const results = [
      rec(1, "Agent A"),                    // automated email 3 days ago → explained
      rec(2, "Agent A"),                    // automated email 20 days ago → outside a 10-day window
      rec(3, "Agent B"),                    // record edited yesterday
      rec(4, "Agent B", "my +plus leads"),  // divergent source
      rec(5, "Agent B"),                    // nothing
      { id: 6, owner: "Agent C", status: "compliant", source_list_ids: [warm.id] },
    ];
    const peopleById = new Map([
      [1, { id: 1, updated: ago(30) }], [2, { id: 2, updated: ago(30) }], [3, { id: 3, updated: ago(1) }],
      [4, { id: 4, updated: ago(30) }], [5, { id: 5, updated: ago(30) }], [6, { id: 6 }],
    ]);
    const automatedAt = new Map([[1, NOW - 3 * 86_400_000], [2, NOW - 20 * 86_400_000]]);
    const g = G.explainAtRisk({ results, peopleById, automatedAt, now: NOW });
    assert.equal(g.total, 5, "compliant leads are not counted");
    assert.deepEqual(g.signals, { automatedEmail: 1, recordEdited: 1, divergentSource: 1, unexplained: 2, byRule: 1 });
    assert.deepEqual(g.byAgent.map((a) => [a.agent, a.atRisk, a.unexplained]), [["Agent B", 3, 1], ["Agent A", 2, 1]]);
    assert.equal(g.byList[0].days, rules.profile === "extended" ? 5 : 10);
    assert.deepEqual(g.profileFields, { people: 6, stageField: 0, timeframeField: 0, fieldNames: {} });
  });

  check("gap: the report section says when the stage/timeframe rule reads nothing", () => {
    const g = G.explainAtRisk({
      results: [{ id: 1, owner: "A", source: "S", status: "at_risk", source_list_ids: [warm.id] }],
      peopleById: new Map([[1, { id: 1 }]]),
      now: NOW,
    });
    const md = G.renderGapSection(g, { battrAtRisk: 19, battrDate: "2026-09-26" }).join("\n");
    assert.match(md, /## Why our at-risk count is higher than Battr's/);
    assert.match(md, /against Battr's \*\*19\*\* \(2026-09-26\)/);
    assert.match(md, /The stage\/timeframe rule is reading nothing/);
    assert.deepEqual(G.renderGapSection({ total: 0 }), [], "nothing to explain, no section");
  });

  check("gap: automated email is measured on the side and never counted as work", () => {
    const index = new Map();
    const automated = new Map();
    const t = fold(index, [
      { created: ago(2), actionPlanId: 7 },
      { created: ago(5), userId: 3 },
    ], { personId: 42, automated });
    assert.equal(t.automated, 1);
    assert.equal(automated.get(42), NOW - 2 * 86_400_000, "the automated send is recorded for the gap section");
    assert.equal(index.get(42).lastOutbound, NOW - 5 * 86_400_000, "only the manual send moved last-touch");
    const plain = new Map();
    fold(plain, [{ created: ago(2), actionPlanId: 7 }], { personId: 43 });
    assert.equal(plain.has(43), false, "without the side map an automated send leaves no trace at all");
  });

  check("gap: the engine measures the gap and puts it in the report", () => {
    const src = readFileSync(join(HERE, "..", "battr-audit.mjs"), "utf8");
    assert.match(src, /foldEmailTouches\(touchIndex, rows, \{ personId: cand\.id, automated: automatedAt \}\)/);
    assert.match(src, /explainAtRisk\(\{\s*now: AUDIT_NOW,\s*results,\s*peopleById,\s*automatedAt,\s*touchIndex,/);
    assert.match(src, /renderGapSection\(gap/);
  });
}


// ─── History must reach past the longest list window ─────────────────────────
{
  const L = await import("./lists.mjs");
  const { rules: R } = await import("./rules.mjs");
  const G = await import("./gap.mjs");

  check("history: the longest window any list judges on is read off the rule JSON", () => {
    assert.equal(L.longestCommWindowDays(), 96, "Quarterly Nurture / Sphere & Past Clients, 93/96");
    assert.equal(L.commWindowDays({ groups: [[{ field: "custom_fields.fub.system_lastCommunication", value: 33 }]] }), 33);
    assert.equal(L.commWindowDays({}), null);
  });

  check("history: the configured lookback covers every list window, with room to spare", () => {
    // 45 days of history against a 93-day list made every lead last called
    // 46-93 days ago read as never contacted: at risk on every run, unable to
    // clear. 100 days cleared that window but cut a 90-day contact cadence
    // short (a call just outside 100 days was invisible). Mike, 29 Nov 2026:
    // 150 days leaves margin around a three-to-four-month cycle. Pinned so a
    // later edit to either number cannot reopen it.
    assert.equal(
      R.activityLookbackDays,
      150,
      "Mike, 29 Nov 2026: 150 days of history around a 90-day contact cadence"
    );
    assert.ok(
      R.activityLookbackDays > L.longestCommWindowDays(),
      `lookback ${R.activityLookbackDays}d must exceed the longest list window ${L.longestCommWindowDays()}d`
    );
    const doc = readFileSync(join(ROOT, "docs", "battr-rules.md"), "utf8");
    assert.match(doc, /last \*\*150 days\*\*/);
  });

  check("history: a quiet lead is described with the configured lookback, not a stale number", () => {
    const gapSrc = readFileSync(join(HERE, "gap.mjs"), "utf8");
    assert.match(gapSrc, /nothing in \$\{rules\.activityLookbackDays\} days/);
    assert.equal(G.lastTouchOf(undefined, {}).via, `nothing in ${R.activityLookbackDays} days`);
  });

  check("history: the engine will not read less than the longest window, whatever rules say", () => {
    const src = readFileSync(join(HERE, "..", "battr-audit.mjs"), "utf8");
    assert.match(src, /Math\.max\(rules\.activityLookbackDays, longestCommWindowDays\(\) \+ 4\)/);
    assert.match(src, /const since = new Date\(Date\.now\(\) - lookbackDays \* DAY_MS\)/);
  });

  check("history: a lead worked on a quarterly cadence is not at risk once its call is in the index", () => {
    const quarterly = L.lists.find((l) => l.name.includes("Quarterly"));
    const now = Date.now();
    const person = {
      id: 7, name: "Q", stage: "Nurture", timeframeId: 4, assignedUserId: 5, assignedTo: "A",
      created: new Date(now - 400 * 86_400_000).toISOString(), source: "Zillow Preferred", tags: [],
    };
    const call = { personId: 7, created: new Date(now - 60 * 86_400_000).toISOString(), isIncoming: false };

    const withCall = foldTouches(new Map(), [call]);
    const seen = classifyForList(normalizeContact(person, withCall.get(7), {}), quarterly, now);
    const blind = classifyForList(normalizeContact(person, undefined, {}), quarterly, now);
    assert.notEqual(seen, null, "the fixture lead must be a Quarterly Nurture member");
    assert.equal(seen, "compliant", "a 60-day-old call satisfies a 93-day window");
    assert.equal(blind, "at_risk", "without it, the same lead reads as never contacted — the bug");
  });
}


// ─── Battr's own stamps as the answer key ─────────────────────────────────────
{
  const G = await import("./gap.mjs");
  const { lists: allLists } = await import("./lists.mjs");
  const NOW = Date.parse("2026-09-28T08:00:00Z");
  const DAYMS = 86_400_000;
  const warm = allLists.find((l) => l.name.includes("Warm Back Up"));

  check("battr stamps: the control group separates leads Battr agrees on from leads only we flag", () => {
    const rec = (id, source = "Zillow Preferred") => ({ id, owner: "A", source, status: "at_risk", source_list_ids: [warm.id] });
    const results = [rec(1), rec(2), rec(3, "my +plus leads")];
    const peopleById = new Map([
      [1, { id: 1, customBattrAtRiskSince: "2026-09-26" }],
      [2, { id: 2 }],
      [3, { id: 3 }],
    ]);
    const automatedAt = new Map([[1, NOW - 2 * DAYMS], [2, NOW - 2 * DAYMS]]);
    const g = G.explainAtRisk({ results, peopleById, automatedAt, now: NOW });
    assert.deepEqual(g.split.battrAgrees, { leads: 1, automatedEmail: 1, divergentSource: 0 });
    assert.deepEqual(g.split.onlyUs, { leads: 2, automatedEmail: 1, divergentSource: 1 });
    const md = G.renderGapSection(g).join("\n");
    assert.match(md, /Battr stamped them too \(Battr agrees\) \| 1 \| 1 \(100%\)/);
  });

  check("battr stamps: a stamp dated two nights ago is still in the 3-day table (the date is the Pacific day of the 7 PM run)", () => {
    // 5 Oct run: Battr's 10-03 stamps were read as midnight UTC, 3.08 days
    // before the audit instant, and fell out of the table a night early.
    const at = Date.parse("2026-10-06T02:00:00Z");
    const peopleById = new Map([
      [1, { id: 1, assignedTo: "A", customBattrAtRiskSince: "2026-10-05" }],
      [2, { id: 2, assignedTo: "A", customBattrAtRiskSince: "2026-10-03" }],
      [3, { id: 3, assignedTo: "A", customBattrAtRiskSince: "2026-10-02" }],
      [4, { id: 4, assignedTo: "A", customBattrAtRiskSince: "2026-10-01" }],
    ]);
    const g = G.explainAtRisk({ results: [], peopleById, now: at });
    assert.deepEqual(g.battrFlagged.map((r) => r.id), [1, 2, 3]);
  });

  check("battr stamps: a lead Battr flagged that we call worked names the touch we counted", () => {
    const results = [
      { id: 10, owner: "A", status: "compliant", source_list_ids: [warm.id] },
      { id: 11, owner: "B", status: "at_risk", source_list_ids: [warm.id] },
    ];
    const peopleById = new Map([
      [10, { id: 10, assignedTo: "A", customBattrAtRiskSince: "2026-09-27" }],
      [11, { id: 11, assignedTo: "B", customBattrAtRiskSince: "2026-09-26" }],
      [12, { id: 12, assignedTo: "C", customBattrAtRiskSince: "2026-09-10" }], // too old to be tonight's
      [13, { id: 13, assignedTo: "D", customBattrAtRiskSince: "2026-09-27" }], // not on our list at all
    ]);
    const touchIndex = new Map([[10, { lastOutbound: NOW - 1 * DAYMS, outVia: "email", lastInbound: 0 }]]);
    const g = G.explainAtRisk({ results, peopleById, touchIndex, now: NOW });
    assert.deepEqual(
      g.battrFlagged.map((r) => [r.id, r.status, r.via, r.daysAgo]),
      [[10, "compliant", "email out", 1], [13, "not on our list", "nothing in 150 days", null], [11, "at_risk", "nothing in 150 days", null]]
    );
    const md = G.renderBattrFlagged(g).join("\n");
    assert.match(md, /Battr stamped \*\*3\*\* lead\(s\)\. We agree on \*\*1\*\*/);
    assert.match(md, /\| 10 \| A \| 2026-09-27 \| compliant \| email out, 1d ago \|/);
    assert.ok(!/name/i.test(md.replace(/names?/gi, "")), "no lead name column");
  });

  check("battr stamps: the channel that set the latest touch is remembered, and only the latest", () => {
    const idx = new Map();
    foldTouches(idx, [{ personId: 1, created: new Date(NOW - 5 * DAYMS).toISOString() }], "call");
    foldTouches(idx, [{ personId: 1, created: new Date(NOW - 9 * DAYMS).toISOString() }], "text");
    assert.equal(idx.get(1).outVia, "call", "an older text does not relabel a newer call");
    foldTouches(idx, [{ personId: 1, created: new Date(NOW - 1 * DAYMS).toISOString() }], "text");
    assert.equal(idx.get(1).outVia, "text");
    assert.equal(G.lastTouchOf(idx.get(1), {}).via, "text out");
    assert.equal(G.lastTouchOf(undefined, { timeframeUpdated: new Date(NOW).toISOString() }).via, "timeframe change");
  });

  check("battr stamps: the report names which stage/timeframe field actually exists", () => {
    const g = G.explainAtRisk({
      results: [{ id: 1, owner: "A", source: "S", status: "at_risk", source_list_ids: [warm.id] }],
      peopleById: new Map([[1, { id: 1, timeframeUpdated: "2026-09-01T00:00:00Z" }]]),
      now: NOW,
    });
    assert.deepEqual(g.profileFields.fieldNames, { timeframeUpdated: 1 });
    const md = G.renderGapSection(g).join("\n");
    assert.match(md, /`timeframeUpdated` 1/);
    assert.match(md, /this system dates stage changes itself by comparing each night's stages with the last/);
  });
}


// ─── Stay strict: a drip is not work (Mike, 28 Sep 2026) ─────────────────────
{
  const { rules: R } = await import("./rules.mjs");
  const G = await import("./gap.mjs");
  const { lists: allLists } = await import("./lists.mjs");
  const warm = allLists.find((l) => l.name.includes("Warm Back Up"));

  check("strict: automated email never counts as working a lead — Mike's decision, pinned", () => {
    assert.equal(R.automatedEmailCountsAsTouch, false);
    const src = readFileSync(join(HERE, "rules.mjs"), "utf8");
    assert.match(src, /Stay strict: agents who let drips do the work get flagged/, "the decision is recorded where the rule lives");
    // Battr's own behaviour, measured on the 28 Sep run: it ignores drips too.
    // Recorded as parity so nobody "fixes" the at-risk gap by flipping this.
    assert.match(src, /CONFIRMED it on the 28 Sep run: 58%/);
    assert.match(src, /this is\s+\* parity, not a divergence/);
    const comm = readFileSync(join(HERE, "communication.mjs"), "utf8");
    assert.match(comm, /if \(origin !== "manual"\) continue;/, "only a manual email reaches the touch index");
  });

  check("strict: the report separates differences you chose from differences nobody has explained", () => {
    const NOW = Date.parse("2026-09-28T08:00:00Z");
    const rec = (id, source = "Zillow Preferred") => ({ id, owner: "A", source, status: "at_risk", source_list_ids: [warm.id] });
    const g = G.explainAtRisk({
      results: [rec(1), rec(2, "Steve Hawks"), rec(3)],
      peopleById: new Map([[1, { id: 1 }], [2, { id: 2 }], [3, { id: 3 }]]),
      automatedAt: new Map([[1, NOW - 86_400_000]]),
      now: NOW,
    });
    // Only the divergent source is a chosen difference. A drip is not: Battr
    // ignores drips too (28 Sep control group), so it separates nothing.
    assert.equal(g.signals.byRule, 1, "the divergent-source lead only");
    const md = G.renderGapSection(g).join("\n");
    assert.match(md, /\*\*1 of 3\*\* are expected differences — the two sources you chose to sweep/);
    assert.match(md, /\*\*2\*\* are not explained by a rule you set/);
    assert.match(md, /Battr ignores these too, so this is not the difference/);
  });
}


// ─── A late-started run belongs to the evening it was scheduled for ──────────
{
  const S = await import("./schedule.mjs");
  const { ptDate: pt } = await import("./classify.mjs");

  check("audit day: Monday 7 PM's run, started by GitHub at 1 AM Tuesday, is still Monday's", () => {
    // 2026-09-29 08:20 UTC = Tue 1:20 AM PDT — the real start time of a Monday-night run.
    const lateStart = new Date("2026-09-29T08:20:00Z");
    assert.equal(S.weekdayIn(lateStart), "Tuesday", "the wall clock is wrong about which night this is");
    assert.equal(S.weekdayIn(S.auditDate(lateStart)), "Monday");
    assert.equal(pt(S.auditDate(lateStart)), "2026-09-28");
    assert.equal(S.isDayAllowed("Weekdays Excluding Monday", S.auditDate(lateStart)), false, "no sweep on Monday night, as Battr");
  });

  check("audit day: Friday night's late run still sweeps, Saturday's does not", () => {
    const friLate = new Date("2026-10-03T08:00:00Z"); // Sat 1 AM PDT
    const satLate = new Date("2026-10-04T08:00:00Z"); // Sun 1 AM PDT
    assert.equal(S.isDayAllowed("Weekdays Excluding Monday", S.auditDate(friLate)), true);
    assert.equal(S.isDayAllowed("Weekdays Excluding Monday", S.auditDate(satLate)), false);
  });

  check("audit day: an on-time 7 PM run and a daytime manual run keep their own day", () => {
    assert.equal(pt(S.auditDate(new Date("2026-09-29T02:00:00Z"))), "2026-09-28", "7 PM PDT Monday");
    assert.equal(pt(S.auditDate(new Date("2026-09-28T17:00:00Z"))), "2026-09-28", "10 AM PDT Monday");
  });

  check("audit day: a Monday-evening run that starts after 7 AM Tuesday belongs to Tuesday", () => {
    // Run 46713635416: cron 02:00 UTC 1 Dec (6 PM PT Mon 30 Nov) started at
    // 18:20 UTC (10:20 AM PT Tuesday). The 7-hour lookback lands after midnight,
    // so the audit evening flips from Monday (no sweeps) to Tuesday (first
    // sweep day). A start just before 7 AM PT would still have been Monday's.
    const veryLate = new Date("2026-12-01T18:20:47Z");
    assert.equal(pt(S.auditDate(veryLate)), "2026-12-01");
    assert.equal(S.weekdayIn(S.auditDate(veryLate)), "Tuesday");
    assert.equal(S.isDayAllowed("Weekdays Excluding Monday", S.auditDate(veryLate)), true);
    assert.equal(pt(S.auditDate(new Date("2026-12-01T14:59:00Z"))), "2026-11-30", "6:59 AM PT Tuesday is still Monday evening");
  });

  check("audit day: BATTR_NOW pins the clock so tests do not depend on the wall calendar", () => {
    const prev = process.env.BATTR_NOW;
    process.env.BATTR_NOW = "2026-11-25T18:00:00.000Z"; // Wed 10:00 AM PT
    try {
      assert.equal(pt(S.auditDate()), "2026-11-25");
      assert.equal(S.weekdayIn(S.auditDate()), "Wednesday");
      assert.equal(S.auditInstant().toISOString(), "2026-11-25T18:00:00.000Z", "a 10 AM PT pin is a daytime run, judged at once");
    } finally {
      if (prev === undefined) delete process.env.BATTR_NOW;
      else process.env.BATTR_NOW = prev;
    }
  });

  check("audit day: the engine reads the audit evening for every date and day filter", () => {
    const src = readFileSync(join(HERE, "..", "battr-audit.mjs"), "utf8");
    assert.match(src, /const AUDIT_DAY = auditDate\(\);/);
    assert.doesNotMatch(src, /ptDate\(\)/, "no date is taken from the wall clock");
    assert.doesNotMatch(src, /isDayAllowed\([^)]*new Date\(\)/, "no day filter reads the wall clock");
    // Three: the nudge and sweep gates, and the single-lead test's own nudge gate.
    // Each one must read the audit evening, which is what the pattern pins.
    assert.equal((src.match(/isDayAllowed\(rules\.\w+DayFilter, AUDIT_DAY/g) ?? []).length, 3);
  });
}


// ─── Lead-level evidence for the remaining gap ───────────────────────────────
{
  const G = await import("./gap.mjs");
  const { lists: allLists } = await import("./lists.mjs");
  const NOW = Date.parse("2026-09-29T08:00:00Z");
  const DAYMS = 86_400_000;
  const monthly = allLists.find((l) => l.name.includes("Monthly Nurture"));

  check("evidence: a Battr-flagged lead shows the exact days elapsed and its list window", () => {
    const g = G.explainAtRisk({
      results: [{ id: 5, owner: "A", status: "compliant", source_list_ids: [monthly.id] }],
      peopleById: new Map([[5, { id: 5, assignedTo: "A", customBattrAtRiskSince: "2026-09-28" }]]),
      touchIndex: new Map([[5, { lastOutbound: NOW - 33.4 * DAYMS, outVia: "call", lastInbound: 0 }]]),
      now: NOW,
    });
    assert.equal(g.battrFlagged[0].elapsed, 33.4);
    assert.equal(g.battrFlagged[0].window, 33);
    assert.match(G.renderBattrFlagged(g).join("\n"), /\| 5 \| A \| 2026-09-28 \| compliant \| call out, 33\.4d ago \| 33d \|/);
  });

  check("evidence: leads only we flag are listed for spot-checking, minus the chosen sources and Battr's own", () => {
    const rec = (id, source = "Zillow Preferred") => ({ id, owner: "A", source, status: "at_risk", source_list_ids: [monthly.id] });
    const g = G.explainAtRisk({
      results: [rec(1), rec(2, "my +plus leads"), rec(3)],
      peopleById: new Map([[1, { id: 1 }], [2, { id: 2 }], [3, { id: 3, customBattrAtRiskSince: "2026-09-27" }]]),
      touchIndex: new Map([[1, { lastOutbound: NOW - 40 * DAYMS, outVia: "text", lastInbound: 0 }]]),
      now: NOW,
    });
    assert.deepEqual(g.onlyUsSample.map((r) => [r.id, r.via, r.elapsed, r.window]), [[1, "text out", 40, 33]]);
    const md = G.renderOnlyUs(g).join("\n");
    assert.match(md, /At risk here, not flagged by Battr — 1 lead\(s\)/);
    assert.match(md, /\| 1 \| A \| 🌱 Monthly Nurture \| 33d \| — \| — \| text out, 40d ago \|/);
  });
}


// ─── Count days the way Battr does (Mike, 29 Sep 2026) ───────────────────────
{
  const F = await import("./filters.mjs");
  const L = await import("./lists.mjs");
  const Src = await import("./sources.mjs");
  const DAYMS = 86_400_000;
  const NOW = Date.parse("2026-09-29T08:00:00Z");
  const ago = (d) => new Date(NOW - d * DAYMS).toISOString();
  const monthly = L.lists.find((l) => l.name.includes("Monthly Nurture"));
  const hot = L.lists.find((l) => l.name.includes("Hot Leads"));
  const warm = L.lists.find((l) => l.name.includes("Warm Back Up"));
  const lead = (extra, touchDaysAgo) =>
    normalizeContact(
      { id: 1, name: "X", assignedUserId: 5, assignedTo: "A", source: "Zillow Preferred", tags: [], ...extra },
      touchDaysAgo === null ? undefined : { lastOutbound: NOW - touchDaysAgo * DAYMS, lastInbound: 0 },
      {}
    );

  check("days: 'more than 33 days' means more than 33 days have passed — not 34", () => {
    assert.equal(F.daysSince(ago(33.4), NOW), 33.4);
    const nurture = { stage: "Nurture", timeframeId: 3, created: ago(400) };
    // The 28 Sep case: Battr warned at 33.x days on the 33-day line; we did not.
    assert.equal(classifyForList(lead(nurture, 33.4), monthly, NOW), "at_risk");
    assert.equal(classifyForList(lead(nurture, 32.9), monthly, NOW), "compliant");
    assert.equal(classifyForList(lead(nurture, 33), monthly, NOW), "compliant", "exactly 33 days is not more than 33");
  });

  check("days: '<' comparisons read the same as before", () => {
    const f = { object: "battr.contact", field: "crm_created_at", operator: "<", value: 10, transform: { type: "days_since" }, value_data_type: "int" };
    assert.equal(F.evaluateCondition(f, { crm_created_at: ago(9.9) }, NOW), true);
    assert.equal(F.evaluateCondition(f, { crm_created_at: ago(10) }, NOW), false);
    assert.equal(F.evaluateCondition(f, { crm_created_at: ago(10.5) }, NOW), false, "floor(10.5) = 10 was not < 10 either");
  });

  check("days: a lead 10.5 days old now belongs to Warm Back Up instead of neither list", () => {
    const young = { stage: "Lead", created: ago(10.5) };
    assert.equal(classifyForList(lead(young, 1), hot, NOW), null, "too old for Hot Leads");
    assert.notEqual(classifyForList(lead(young, 1), warm, NOW), null, "old enough for Warm Back Up");
  });

  check("days: a never-contacted lead is still infinitely overdue", () => {
    assert.equal(F.daysSince(null, NOW), Number.POSITIVE_INFINITY);
    assert.equal(F.daysSince("not a date", NOW), Number.POSITIVE_INFINITY);
  });

  check("sources: Ylopo PPC+ is audited as a Ylopo source, as Battr does", () => {
    assert.equal(Src.bucketForSource("Ylopo PPC+"), Src.bucketForSource("Ylopo"));
    assert.equal(Src.isSourceAudited("Ylopo PPC+"), true);
  });
}


// ─── Judge every threshold at 7 PM PT, like Battr ────────────────────────────
{
  const S = await import("./schedule.mjs");

  check("instant: a run GitHub starts at 1 AM is judged at the 7 PM it was scheduled for", () => {
    // Real: Monday-night run started 2026-09-29 08:20Z (1:20 AM PDT Tuesday).
    assert.equal(S.auditInstant(new Date("2026-09-29T08:20:00Z")).toISOString(), "2026-09-29T02:00:00.000Z");
    assert.equal(S.auditInstant(new Date("2026-09-29T03:10:00Z")).toISOString(), "2026-09-29T02:00:00.000Z", "an on-time run, 7:10 PM");
    assert.equal(S.auditInstant(new Date("2026-09-29T14:30:00Z")).toISOString(), "2026-09-29T14:30:00.000Z", "a 7:30 AM run is past the window and has no 7 PM to align to");
  });

  check("instant: winter time moves the instant an hour, daytime manual runs are judged at once", () => {
    assert.equal(S.auditInstant(new Date("2026-12-15T09:00:00Z")).toISOString(), "2026-12-15T03:00:00.000Z", "PST: 1 AM is 09:00Z, 7 PM is 03:00Z");
    const tenAm = new Date("2026-09-28T17:00:00Z");
    assert.equal(S.auditInstant(tenAm).toISOString(), tenAm.toISOString());
  });

  check("instant: the engine judges every list at that instant, and exact days make the hour matter", () => {
    const src = readFileSync(join(HERE, "..", "battr-audit.mjs"), "utf8");
    assert.match(src, /const AUDIT_NOW = auditInstant\(\)\.getTime\(\);/);
    assert.match(src, /runCombinedList\(contacts, combined, AUDIT_NOW\)/);
    assert.match(src, /runReportOnlyLists\(contacts, reportOnlyLists\(\), AUDIT_NOW\)/);
    assert.match(src, /now: AUDIT_NOW,/);
    assert.doesNotMatch(src, /runCombinedList\([^)]*Date\.now\(\)/);
    // The skew this removes: a lead 33.2 days stale at 8 AM UTC was 32.95 days stale at Battr's 2 AM.
    const D = 86_400_000;
    const touch = Date.parse("2026-08-28T03:12:00Z");
    assert.ok((Date.parse("2026-09-30T08:00:00Z") - touch) / D > 33);
    assert.ok((Date.parse("2026-09-30T02:00:00Z") - touch) / D < 33);
  });
}


// ─── What sets the leads only we flag apart ──────────────────────────────────
{
  const G = await import("./gap.mjs");
  const { lists: allLists } = await import("./lists.mjs");
  const NOW = Date.parse("2026-09-30T02:00:00Z");
  const monthly = allLists.find((l) => l.name.includes("Monthly Nurture"));

  check("lift: facts are labels and counts — never a name, number or address", () => {
    const f = G.factsOf(
      { id: 1, name: "Jane Doe", stage: "Nurture", source: "Zillow", timeframeId: 3, tags: ["YPRIORITY", "jane@x.com", "5551234567"], created: new Date(NOW - 40 * 86_400_000).toISOString(), emails: [{ value: "a@b.c" }], phones: [] },
      { source_list_ids: [monthly.id] }, NOW
    );
    assert.ok(f.has("stage: Nurture") && f.has("source: Zillow") && f.has("timeframe id: 3"));
    assert.ok(f.has("tag: YPRIORITY") && f.has("lead age: 30-90d") && f.has("list: 🌱 Monthly Nurture"));
    assert.ok(f.has("has field: emails") && !f.has("has field: phones"), "an empty field is not present");
    assert.ok(![...f].some((x) => /Jane|@|5551234567/.test(x)), "no name, email or number");
  });

  check("lift: a fact common on one side and rare on the other is surfaced, in both directions", () => {
    const mk = (facts) => new Set(facts);
    const only = [...Array(10)].map(() => mk(["tag: Drip", "stage: Nurture"]));
    const battr = [...Array(10)].map((_, i) => mk(["stage: Nurture", i < 8 ? "tag: YPRIORITY" : "x"]));
    const l = G.liftBetween(only, battr);
    assert.deepEqual(l.moreInB.map((r) => r.fact), ["tag: Drip"]);
    assert.deepEqual(l.moreInA.map((r) => r.fact), ["tag: YPRIORITY"]);
    assert.ok(!l.moreInB.some((r) => r.fact === "stage: Nurture"), "a fact both sides share is not a difference");
    assert.deepEqual(G.liftBetween(only.slice(0, 3), battr, { minCount: 4 }).moreInB, [], "too few leads to say anything");
  });

  check("lift: the report names the gap, and the Battr-flagged table says why a lead is off our list", () => {
    const warm = allLists.find((l) => l.name.includes("Warm Back Up"));
    const rec = (id) => ({ id, owner: "A", source: "Zillow Preferred", status: "at_risk", source_list_ids: [warm.id] });
    const peopleById = new Map([
      ...[1, 2, 3, 4, 5].map((i) => [i, { id: i, stage: "Nurture", source: "Zillow Preferred", timeframeId: 3, tags: ["Drip"] }]),
      [9, { id: 9, assignedUserId: 5, assignedTo: "B", stage: "Nurture", source: "Ylopo", timeframeId: 5, customBattrAtRiskSince: "2026-09-29" }],
      [10, { id: 10, assignedUserId: 5, assignedTo: "B", stage: "Lead", source: "Ylopo", timeframeId: 1, customBattrAtRiskSince: "2026-09-28" }],
    ]);
    const g = G.explainAtRisk({ results: [1, 2, 3, 4, 5].map(rec), peopleById, now: NOW });
    const md = G.renderGapSection(g).join("\n");
    assert.match(md, /### What sets the 5 leads only we flag apart from the 2 Battr stamped/);
    assert.match(md, /Stage · timeframe id · source/);
    assert.match(md, /\| 9 \| B \| 2026-09-29 \| not on our list \|.*\| Nurture · 5 · Ylopo \|/, "a timeframe of No Plans explains an absent lead");
    assert.match(md, /### At risk here, not flagged by Battr — 5 lead\(s\)/);
    assert.match(md, /\| Stage \| Source \|/);
  });
}


// ─── Stage changes, dated by diffing nightly (FUB will not say when) ─────────
{
  const St = await import("./stages.mjs");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir: td } = await import("node:os");
  const DAYMS = 86_400_000;
  const NOW = Date.parse("2026-09-30T08:00:00Z");
  const empty = { stages: new Map(), since: null };
  const fresh = () => [{ id: 1, stageId: 4 }, { id: 2, stageId: 4 }];

  check("stages: the first night records a baseline and changes nothing", () => {
    const people = fresh();
    const r = St.applyStageChanges(people, empty, NOW);
    assert.equal(r.baseline, true);
    assert.equal(r.moved, 0);
    assert.equal(r.tracked, 2);
    assert.equal(r.since, "2026-09-30");
    assert.ok(people.every((p) => p.stageUpdated === undefined), "no lead looks worked on a cold start");
  });

  check("stages: a lead whose stage moved is dated to that run; one that did not is left alone", () => {
    const base = St.applyStageChanges(fresh(), empty, NOW - DAYMS);
    const people = [{ id: 1, stageId: 6 }, { id: 2, stageId: 4 }, { id: 3, stageId: 4 }];
    const r = St.applyStageChanges(people, base, NOW);
    assert.equal(r.moved, 1);
    assert.equal(people[0].stageUpdated, new Date(NOW).toISOString());
    assert.equal(people[1].stageUpdated, undefined);
    assert.equal(people[2].stageUpdated, undefined, "a lead we have never seen has no history to diff");
    assert.equal(r.since, "2026-09-29", "tracking since the baseline night");
  });

  check("stages: a recorded change survives a rerun and is not re-dated", () => {
    const base = St.applyStageChanges(fresh(), empty, NOW - 2 * DAYMS);
    const moved = St.applyStageChanges([{ id: 1, stageId: 6 }], base, NOW - DAYMS);
    const again = [{ id: 1, stageId: 6 }];
    St.applyStageChanges(again, moved, NOW);
    assert.equal(again[0].stageUpdated, new Date(NOW - DAYMS).toISOString(), "dated to the night it was seen, not today");
  });

  check("stages: leads missing from tonight's pull keep their record, and a date FUB supplies wins", () => {
    const base = St.applyStageChanges(fresh(), empty, NOW - DAYMS);
    const r = St.applyStageChanges([{ id: 1, stageId: 4 }], base, NOW);
    assert.ok(r.stages.has(2), "a smart-list run must not forget everyone else");
    const native = [{ id: 1, stageId: 9, stageUpdated: "2026-09-01T00:00:00Z" }];
    St.applyStageChanges(native, base, NOW);
    assert.equal(native[0].stageUpdated, "2026-09-01T00:00:00Z");
  });

  check("stages: the state round-trips through its file", () => {
    const dir = mkdtempSync(join(td(), "stages-"));
    try {
      const path = join(dir, "state", St.STAGE_STATE_FILE);
      const base = St.applyStageChanges(fresh(), empty, NOW - DAYMS);
      const moved = St.applyStageChanges([{ id: 1, stageId: 6 }, { id: 2, stageId: 4 }], base, NOW);
      St.saveStageState(path, moved.stages, moved.since);
      const back = St.loadStageState(path);
      assert.equal(back.since, "2026-09-29");
      assert.deepEqual(back.stages.get(1), { stage: "#6", changedAt: NOW });
      assert.deepEqual(back.stages.get(2), { stage: "#4", changedAt: null });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  check("stages: a recorded change clears a flag, and only ever clears one", () => {
    const L = lists;
    const monthly = L.find((l) => l.name.includes("Monthly Nurture"));
    const person = { id: 7, name: "X", assignedUserId: 5, assignedTo: "A", source: "Zillow Preferred", stage: "Nurture", timeframeId: 3, created: new Date(NOW - 400 * DAYMS).toISOString(), tags: [] };
    const touch = { lastOutbound: NOW - 40 * DAYMS, lastInbound: 0 };
    assert.equal(classifyForList(normalizeContact(person, touch, {}), monthly, NOW), "at_risk", "40 days quiet on a 33-day list");
    const moved = { ...person, stageUpdated: new Date(NOW - 1 * DAYMS).toISOString() };
    assert.equal(classifyForList(normalizeContact(moved, touch, {}), monthly, NOW), "compliant", "moved yesterday");
    const old = { ...person, stageUpdated: new Date(NOW - 60 * DAYMS).toISOString() };
    assert.equal(classifyForList(normalizeContact(old, touch, {}), monthly, NOW), "at_risk", "an old move does not help a lead that has since gone quiet");
  });

  check("stages: the engine diffs before normalising, saves the state, and reports the count", () => {
    const src = readFileSync(join(HERE, "..", "battr-audit.mjs"), "utf8");
    assert.match(src, /applyStageChanges\(people, loadStageState\(stageStatePath\)\)/);
    assert.match(src, /saveStageState\(stageStatePath, stageTracking\.stages, stageTracking\.since\)/);
    assert.ok(src.indexOf("applyStageChanges(people") < src.indexOf("normalizeContact(p, touchIndex.get(p.id)"), "stamped before the leads are normalised");
    assert.match(src, /Stage changes counted as work/);
  });
}


// ─── Which FUB field is Battr's "last communication"? ────────────────────────
{
  const G = await import("./gap.mjs");
  const { lists: allLists } = await import("./lists.mjs");
  const NOW = Date.parse("2026-10-01T02:00:00Z");
  const D = 86_400_000;
  const iso = (d) => new Date(NOW - d * D).toISOString();
  const monthly = allLists.find((l) => l.name.includes("Monthly Nurture"));

  check("date fields: a field inside the window for most leads we flag, and few Battr flagged, is surfaced", () => {
    const only = [...Array(8)].map((_, i) => ({ person: { id: i, lastSentInboxAppMessage: iso(5), lastEmail: iso(60), created: iso(2), customBattrAtRiskSince: iso(1) }, window: 33 }));
    const battr = [...Array(6)].map((_, i) => ({ person: { id: 100 + i, lastSentInboxAppMessage: iso(70), lastEmail: iso(60), created: iso(2) }, window: 33 }));
    const r = G.dateFieldWindows(only, battr, NOW);
    assert.deepEqual(r.fields.map((f) => f.field), ["lastSentInboxAppMessage"]);
    assert.deepEqual([r.fields[0].b, r.fields[0].a, r.sizeB, r.sizeA], [8, 0, 8, 6]);
    assert.ok(!r.fields.some((f) => /created|customBattr|lastEmail/.test(f.field)), "creation date, Battr's own fields, and a field that does not separate are not candidates");
  });

  check("date fields: a lead with no list window is not judged, and values that are not dates are ignored", () => {
    const only = [...Array(6)].map((_, i) => ({ person: { id: i, lastX: iso(1), note: "2026 plan", lastXId: 12345 }, window: i < 5 ? 33 : null }));
    const r = G.dateFieldWindows(only, [{ person: { id: 9, lastX: iso(90) }, window: 33 }], NOW, { minCount: 4 });
    assert.equal(r.sizeB, 5);
    assert.deepEqual(r.fields.map((f) => f.field), ["lastX"]);
  });

  check("date fields: Battr's control group is leads still with an agent — a swept lead is a different animal", () => {
    const rec = (id) => ({ id, owner: "A", source: "Zillow Preferred", status: "at_risk", source_list_ids: [monthly.id] });
    const people = new Map([
      [1, { id: 1, customBattrAtRiskSince: iso(1), assignedUserId: 5 }],
      [2, { id: 2, customBattrAtRiskSince: iso(1), assignedUserId: 32, assignedPondId: 20 }],
    ]);
    const g = G.explainAtRisk({ results: [rec(1)], peopleById: people, now: NOW });
    assert.equal(g.lift.sizeA, 1, "the pond lead is not in the control group");
  });

  check("date fields: the report says plainly when no field explains it", () => {
    const md = G.renderDateFields({ dateFields: { sizeB: 40, sizeA: 9, fields: [] } }).join("\n");
    assert.match(md, /No date field separates the two groups/);
    const md2 = G.renderDateFields({ dateFields: { sizeB: 40, sizeA: 9, fields: [{ field: "lastSentEmail", b: 38, a: 1, diff: 0.84 }] } }).join("\n");
    assert.match(md2, /\| `lastSentEmail` \| 38 of 40 \(95%\) \| 1 of 9 \(11%\) \|/);
    assert.deepEqual(G.renderDateFields({}), []);
  });
}


// ─── FUB's last-email dates count as work (found 2 Oct 2026) ─────────────────
{
  const C = await import("./communication.mjs");
  const G = await import("./gap.mjs");
  const R2 = (await import("./rules.mjs")).rules;
  const DAYMS = 86_400_000;
  const NOW = Date.parse("2026-10-02T02:00:00Z");
  const ago = (d) => new Date(NOW - d * DAYMS).toISOString();
  const monthly = lists.find((l) => l.name.includes("Monthly Nurture"));
  const person = (extra = {}) => ({
    id: 7, name: "X", assignedUserId: 5, assignedTo: "A", source: "Zillow Preferred", stage: "Nurture", timeframeId: 3,
    created: ago(400), tags: [], ...extra,
  });
  const touch = { lastOutbound: NOW - 40 * DAYMS, lastInbound: 0 };

  check("email dates: a lead with a recent FUB email date is not at risk — and is without it", () => {
    assert.equal(R2.fubEmailActivityCountsAsTouch, true);
    assert.equal(classifyForList(normalizeContact(person(), touch, {}), monthly, NOW), "at_risk", "40 days quiet on a 33-day list");
    const c = normalizeContact(person({ lastSentEmail: ago(5) }), touch, {});
    assert.equal(classifyForList(c, monthly, NOW), "compliant");
    assert.equal(c.touch_via, "fub email", "the report can say this lead was saved by it");
    assert.equal(normalizeContact(person({ lastSentEmail: ago(5) }), { lastOutbound: NOW - 2 * DAYMS, lastInbound: 0 }, {}).touch_via, null, "a call that is newer wins, and takes the credit");
  });

  check("email dates: the newest of the two fields counts; an old one does not rescue a lead", () => {
    assert.equal(C.latestProfileTouchAt({ lastSentEmail: ago(40), lastEmail: ago(3) }, C.FUB_EMAIL_FIELDS), NOW - 3 * DAYMS);
    assert.equal(C.latestProfileTouchAt({}, C.FUB_EMAIL_FIELDS), null);
    assert.equal(classifyForList(normalizeContact(person({ lastSentEmail: ago(50), lastEmail: ago(45) }), touch, {}), monthly, NOW), "at_risk");
  });

  check("email dates: when inbound contact does not count, a received email cannot save a lead", () => {
    const p = person({ lastSentEmail: ago(60), lastEmail: ago(2) });
    assert.equal(classifyForList(normalizeContact(p, touch, {}, { inboundCountsAsTouch: false }), monthly, NOW), "at_risk");
    assert.equal(classifyForList(normalizeContact(p, touch, {}, { inboundCountsAsTouch: true }), monthly, NOW), "compliant");
  });

  check("email dates: a drip still does not count — only these dates do", () => {
    // A lead with an automated email in the index and no FUB email date stays at risk.
    const idx = new Map();
    C.foldEmailTouches(idx, [{ created: ago(2), actionPlanId: 9 }], { personId: 7, automated: new Map() });
    assert.equal(idx.has(7), false);
    assert.equal(classifyForList(normalizeContact(person(), touch, {}), monthly, NOW), "at_risk");
    assert.equal(R2.automatedEmailCountsAsTouch, false);
  });

  check("email dates: the report re-checks the evidence, and fails loudly if it stops holding", () => {
    const flagged = (extra) => ({ id: 1, assignedUserId: 5, customBattrAtRiskSince: ago(1), ...extra });
    const rec = (id) => ({ id, owner: "A", source: "Z", status: "at_risk", source_list_ids: [monthly.id] });
    const ok = G.explainAtRisk({ results: [rec(1)], peopleById: new Map([[1, flagged({ lastSentEmail: ago(60) })]]), now: NOW });
    assert.deepEqual(ok.emailCheck, { leads: 1, inWindow: 0 });
    assert.match(G.renderEmailCheck(ok).join("\n"), /\*\*0 of 1\*\* leads Battr flagged have a Follow Up Boss last-email date inside their window/);
    const bad = G.explainAtRisk({ results: [rec(1)], peopleById: new Map([[1, flagged({ lastSentEmail: ago(5) })]]), now: NOW });
    assert.match(G.renderEmailCheck(bad).join("\n"), /Email-date rule check FAILED: 1 of 1/);
    assert.deepEqual(G.renderEmailCheck({}), []);
  });

  check("email dates: the engine reports how many leads it saves", () => {
    const src = readFileSync(join(HERE, "..", "battr-audit.mjs"), "utf8");
    assert.match(src, /touch_via === "fub email"/);
    assert.match(src, /Follow Up Boss last-email dates counted as work/);
  });
}


// ─── Activity after Battr's run is not evidence about Battr ──────────────────
{
  const G = await import("./gap.mjs");
  const { lists: allLists } = await import("./lists.mjs");
  const NOW = Date.parse("2026-10-06T02:00:00Z");
  const D = 86_400_000;
  const iso = (d) => new Date(NOW - d * D).toISOString();
  const monthly = allLists.find((l) => l.name.includes("Monthly Nurture"));

  check("after the run: a date from the hours after 7 PM does not count as inside Battr's window", () => {
    const only = [...Array(5)].map((_, i) => ({ person: { id: i, lastX: iso(2) }, window: 33 }));
    // Five leads Battr flagged whose field is dated six hours AFTER the audit instant.
    const battr = [...Array(5)].map((_, i) => ({ person: { id: 10 + i, lastX: new Date(NOW + 6 * 3_600_000).toISOString() }, window: 33 }));
    const r = G.dateFieldWindows(only, battr, NOW);
    assert.deepEqual([r.fields[0].field, r.fields[0].b, r.fields[0].a], ["lastX", 5, 0], "Battr's group reads 0, not 5");
  });

  check("after the run: the email-date rule check does not fail on an email Battr could not have seen", () => {
    const rec = { id: 1, owner: "A", source: "Z", status: "at_risk", source_list_ids: [monthly.id] };
    const late = G.explainAtRisk({
      results: [rec],
      peopleById: new Map([[1, { id: 1, assignedUserId: 5, customBattrAtRiskSince: iso(1), lastSentEmail: new Date(NOW + 3 * 3_600_000).toISOString() }]]),
      now: NOW,
    });
    assert.deepEqual(late.emailCheck, { leads: 1, inWindow: 0 });
    const early = G.explainAtRisk({
      results: [rec],
      peopleById: new Map([[1, { id: 1, assignedUserId: 5, customBattrAtRiskSince: iso(1), lastSentEmail: iso(5) }]]),
      now: NOW,
    });
    assert.deepEqual(early.emailCheck, { leads: 1, inWindow: 1 }, "an email before the run still fails the check");
  });

  check("after the run: the tables say so instead of printing a negative number of days", () => {
    const g = G.explainAtRisk({
      results: [{ id: 1, owner: "A", status: "compliant", source_list_ids: [monthly.id] }],
      peopleById: new Map([[1, { id: 1, assignedUserId: 5, assignedTo: "A", customBattrAtRiskSince: iso(0.5) }]]),
      touchIndex: new Map([[1, { lastOutbound: NOW + 0.3 * D, outVia: "call", lastInbound: 0 }]]),
      now: NOW,
    });
    const md = G.renderBattrFlagged(g).join("\n");
    assert.match(md, /call out, after the 7 PM run/);
    assert.ok(!/-0\.3d/.test(md));
  });
}

// ─── Nightly trigger: once-per-audit-day guard + Vercel dispatch ──────────────
{
  const N = await import("./nightly-guard.mjs");
  const { mkdtempSync, existsSync: exists, readFileSync: read } = await import("node:fs");
  const { execFileSync } = await import("node:child_process");

  const at = (iso) => new Date(iso);
  // Vercel cron 03:00 UTC: 7 PM PST in winter, 8 PM PDT in summer.
  const VERCEL_WINTER = at("2026-12-03T03:00:00Z"); // Wed 2 Dec, 7 PM PST
  const VERCEL_SUMMER = at("2027-07-15T03:00:00Z"); // Wed 14 Jul, 8 PM PDT
  const GH_SCHEDULE_WINTER = at("2026-12-03T02:00:00Z"); // 6 PM PST
  const GH_LATE_GHOST = at("2026-12-01T18:20:47Z"); // the 1 Dec run: 10:20 AM PT

  check("nightly guard: a 7 PM PT Vercel dispatch belongs to that evening (winter and summer)", () => {
    assert.equal(N.nightlyDay(VERCEL_WINTER), "2026-12-02");
    assert.equal(N.nightlyDay(VERCEL_SUMMER), "2027-07-14");
    assert.equal(N.nightlyDay(GH_SCHEDULE_WINTER), "2026-12-02");
    assert.equal(N.nightlyDay(at("2026-12-03T10:00:00Z")), "2026-12-02", "a 2 AM PT start is still that evening");
  });

  check("nightly guard: the first automated start of the day runs", () => {
    for (const ev of [{ event: "schedule" }, { event: "workflow_dispatch", trigger: "vercel-cron" }]) {
      const d = N.decideNightly({ ...ev, now: VERCEL_WINTER, markerExists: false });
      assert.equal(d.run, true);
      assert.equal(d.day, "2026-12-02");
    }
  });

  check("nightly guard: a second automated start for the same day skips (late schedule after Vercel, or the reverse)", () => {
    const lateSchedule = at("2026-12-03T08:30:00Z"); // 12:30 AM PT, still Dec 2's evening
    assert.equal(N.nightlyDay(lateSchedule), "2026-12-02");
    assert.equal(N.decideNightly({ event: "schedule", now: lateSchedule, markerExists: true }).run, false);
    assert.equal(N.decideNightly({ event: "workflow_dispatch", trigger: "vercel-cron", now: VERCEL_WINTER, markerExists: true }).run, false);
    assert.match(N.decideNightly({ event: "schedule", now: lateSchedule, markerExists: true }).reason, /already ran/);
  });

  check("nightly guard: a stale GitHub schedule (7 AM-5 PM PT) skips, so it cannot take the next day's slot", () => {
    const d = N.decideNightly({ event: "schedule", now: GH_LATE_GHOST, markerExists: false });
    assert.equal(d.run, false);
    assert.match(d.reason, /stale/);
    assert.equal(N.isStaleStart(at("2026-12-02T14:59:00Z")), false, "6:59 AM PT is still last night");
    assert.equal(N.isStaleStart(at("2026-12-02T15:00:00Z")), true, "7:00 AM PT is not");
    assert.equal(N.isStaleStart(at("2026-12-03T00:59:00Z")), true, "4:59 PM PT is not tonight yet");
    assert.equal(N.isStaleStart(at("2026-12-03T01:00:00Z")), false, "5 PM PT is");
    assert.equal(N.isStaleStart(VERCEL_SUMMER), false);
  });

  check("nightly guard: a person pressing Run workflow is never blocked", () => {
    for (const now of [GH_LATE_GHOST, VERCEL_WINTER]) {
      const d = N.decideNightly({ event: "workflow_dispatch", trigger: "manual", now, markerExists: true });
      assert.equal(d.run, true);
      assert.equal(N.decideNightly({ event: "workflow_dispatch", trigger: "", now, markerExists: true }).run, true);
    }
  });

  check("nightly guard: CLI writes the marker, then a second check for that day says skip", () => {
    const dir = mkdtempSync(join(tmpdir(), "battr-guard-"));
    const run = (mode, env) =>
      execFileSync("node", [join(HERE, "nightly-guard.mjs"), mode], {
        env: { ...process.env, BATTR_LOG_DIR: dir, BATTR_NOW: VERCEL_WINTER.toISOString(), GITHUB_EVENT_NAME: "workflow_dispatch", BATTR_TRIGGER: "vercel-cron", GITHUB_OUTPUT: join(dir, "out.txt"), ...env },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    try {
      run("check");
      assert.match(read(join(dir, "out.txt"), "utf8"), /run=true\naudit_day=2026-12-02\n/);
      run("mark", { BATTR_AUDIT_DAY: "2026-12-02", BATTR_LIVE: "true", GITHUB_RUN_ID: "123" });
      const marker = JSON.parse(read(join(dir, "nightly", "2026-12-02.json"), "utf8"));
      assert.equal(marker.auditDay, "2026-12-02");
      assert.equal(marker.live, true);
      assert.equal(marker.trigger, "vercel-cron");
      rmSync(join(dir, "out.txt"));
      run("check", { GITHUB_EVENT_NAME: "schedule", BATTR_TRIGGER: "", BATTR_NOW: "2026-12-03T08:00:00Z" });
      assert.match(read(join(dir, "out.txt"), "utf8"), /run=false\naudit_day=2026-12-02\n/, "a late schedule for the same evening skips");
      rmSync(join(dir, "out.txt"));
      run("check", { BATTR_NOW: "2026-12-04T03:00:00Z" });
      assert.match(read(join(dir, "out.txt"), "utf8"), /run=true\naudit_day=2026-12-03\n/, "the next evening is a new day");
      assert.ok(exists(join(dir, "nightly", "2026-12-02.json")));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  check("nightly trigger: workflow wiring — dispatch input, guard job, concurrency, schedule kept", () => {
    const wf = read(join(ROOT, ".github", "workflows", "battr-audit.yml"), "utf8");
    assert.match(wf, /workflow_dispatch:/);
    assert.match(wf, /schedule:\s*\n\s*- cron: "0 2 \* \* \*"/, "the GitHub schedule stays as a backup");
    assert.match(wf, /trigger:\s*\n\s*description:[^\n]*\n\s*type: choice\s*\n\s*default: "manual"[\s\S]*?- "vercel-cron"/);
    assert.match(wf, /concurrency:\s*\n\s*group: battr-audit\s*\n\s*cancel-in-progress: false/);
    assert.match(wf, /\n  guard:[\s\S]*node scripts\/battr\/nightly-guard\.mjs check/);
    assert.match(wf, /\n  audit:\s*\n\s*needs: guard\s*\n\s*if: needs\.guard\.outputs\.run == 'true'/);
    assert.match(wf, /node scripts\/battr\/nightly-guard\.mjs mark/);
    // The Vercel dispatch honors the BATTR_LIVE repo variable like the schedule, and cannot go live by itself.
    assert.match(wf, /BATTR_LIVE: \$\{\{ inputs\.mode == 'live' \|\| \(\(github\.event_name == 'schedule' \|\| inputs\.trigger == 'vercel-cron'\) && vars\.BATTR_LIVE == 'true'\) \}\}/);
    // The marker is committed with the audit trail (it lives under battr-logs/).
    assert.match(wf, /git add battr-logs\//);
  });

  check("nightly trigger: Vercel cron entry and endpoint are wired and secured", () => {
    const vj = JSON.parse(read(join(ROOT, "vercel.json"), "utf8"));
    const entry = vj.crons.find((c) => c.path === "/api/cron/battr-trigger");
    assert.ok(entry, "vercel.json has the cron");
    assert.equal(entry.schedule, "0 3 * * *");
    const route = read(join(ROOT, "src", "app", "api", "cron", "battr-trigger", "route.ts"), "utf8");
    assert.match(route, /process\.env\.CRON_SECRET/);
    assert.match(route, /timingSafeEqual/);
    assert.match(route, /Bearer \$\{secret\}/);
    assert.match(route, /GITHUB_DISPATCH_TOKEN/);
    assert.match(route, /actions\/workflows\/\$\{WORKFLOW_FILE\}\/dispatches/);
    assert.match(route, /WORKFLOW_FILE = "battr-audit\.yml"/);
    assert.match(route, /trigger: "vercel-cron"/);
    assert.match(route, /DEFAULT_REF = "main"/);
    assert.doesNotMatch(route, /searchParams/, "the secret is never accepted in the URL");
    assert.doesNotMatch(route, /console\.(log|error)\([^)]*\$\{(token|secret)\}/, "neither secret is ever logged");
    assert.doesNotMatch(route, /json\([^)]*\b(token|secret)\b[^)]*\)/, "neither secret is ever returned");
  });
}



// ------------------------------------------- upcoming task / appointment hold, live stages (Mike, 10 Dec 2026)

console.log("\nUpcoming task / appointment hold and live-stage clients (Mike, 10 Dec 2026)");

{
  const TODAY = "2026-12-15";
  const idx = (tasks = [], appointments = [], failed = null) => indexCommitments({ tasks, appointments, todayYmd: TODAY, failed });

  check("hold: an open task due in the future holds the lead", () => {
    const i = idx([{ id: 1, personId: 501, dueDate: "2026-12-20", isCompleted: 0 }]);
    assert.equal(commitmentHold(501, i)?.kind, "task");
    assert.match(commitmentHold(501, i).reason, /open task due 2026-12-20/);
    assert.equal(commitmentHold(502, i), null, "another lead is not held");
  });

  check("hold: an open task dated today holds the lead (Pacific day, timed or not)", () => {
    assert.equal(commitmentHold(501, idx([{ id: 1, personId: 501, dueDate: TODAY, isCompleted: false }]))?.kind, "task");
    // 11:30 PM PT on the 15th is 07:30 UTC on the 16th: still today in Pacific time.
    const timed = idx([{ id: 2, personId: 501, dueDate: "2026-12-16", dueDateTime: "2026-12-16T07:30:00Z", isCompleted: 0 }]);
    assert.equal(taskDueDay({ dueDateTime: "2026-12-16T07:30:00Z" }), TODAY);
    assert.match(commitmentHold(501, timed).reason, /\(today\)/);
  });

  check("hold: an overdue open task does NOT hold the lead", () => {
    assert.equal(commitmentHold(501, idx([{ id: 1, personId: 501, dueDate: "2026-12-14", isCompleted: 0 }])), null);
    // 5:30 PM PT on the 14th is the 15th in UTC — still overdue, as FUB's own dueDate says.
    assert.equal(commitmentHold(501, idx([{ id: 2, personId: 501, dueDate: "2026-12-14", dueDateTime: "2026-12-15T01:30:00Z", isCompleted: 0 }])), null);
  });

  check("hold: a completed task does NOT hold the lead, even one dated in the future", () => {
    assert.equal(commitmentHold(501, idx([{ id: 1, personId: 501, dueDate: "2026-12-20", isCompleted: 1, completed: "2026-12-14T18:00:00Z" }])), null);
    assert.equal(commitmentHold(501, idx([{ id: 1, personId: 501, dueDate: "2026-12-20", isCompleted: true }])), null);
    assert.equal(isTaskCompleted({ isCompleted: 0, completed: null }), false);
  });

  check("hold: an appointment today or later holds every lead invited to it; a past or cancelled one does not", () => {
    const appts = [
      { id: 10, start: "2026-12-18T19:00:00Z", invitees: [{ userId: 11, personId: null }, { personId: 601 }] },
      { id: 11, start: "2026-12-15T16:00:00Z", invitees: [{ personId: 602 }, { personId: 603 }] }, // 8 AM PT today
      { id: 12, start: "2026-12-14T23:00:00Z", invitees: [{ personId: 604 }] }, // 3 PM PT yesterday
      { id: 13, start: "2026-12-19T19:00:00Z", outcome: "Canceled", invitees: [{ personId: 605 }] },
    ];
    const i = idx([], appts);
    assert.equal(commitmentHold(601, i)?.kind, "appointment");
    assert.match(commitmentHold(602, i).reason, /appointment on 2026-12-15 \(today\)/);
    assert.equal(commitmentHold(603, i)?.kind, "appointment", "every lead on the invite");
    assert.equal(commitmentHold(604, i), null, "a past appointment does not hold");
    assert.equal(commitmentHold(605, i), null, "a cancelled appointment does not hold");
    assert.deepEqual(appointmentPersonIds(appts[0]), [601], "agents on the invite are users, not leads");
    assert.equal(appointmentHolds({ start: "2026-12-15T07:59:00Z" }, TODAY), false, "11:59 PM PT yesterday is yesterday");
  });

  check("hold: a failed task or appointment read holds every lead — nothing is acted on a guess", () => {
    const i = idx([], [], "tasks: FUB GET /tasks → 403");
    const h = commitmentHold(777, i);
    assert.equal(h?.kind, "lookup_failed");
    assert.match(h.reason, /lookup failed/);
  });

  check("hold: loadCommitments reads two bulk windows and reports a failure instead of throwing", async () => {
    const seen = [];
    const ok = { openTasksDueFrom: async (d) => (seen.push(["tasks", d]), [{ id: 1, personId: 9, dueDate: TODAY, isCompleted: 0 }]), appointmentsBetween: async (s, e) => (seen.push(["appts", s, e]), []) };
    const i = await loadCommitments(ok, TODAY);
    assert.equal(i.failed, null);
    assert.equal(commitmentHold(9, i)?.kind, "task");
    assert.deepEqual(seen[0], ["tasks", "2026-12-14"], "the window opens a day early and is judged in Pacific time");
    assert.equal(seen[1][1], "2026-12-14T00:00:00Z");
    const bad = { openTasksDueFrom: async () => { throw new Error("403"); }, appointmentsBetween: async () => [] };
    const j = await loadCommitments(bad, TODAY);
    assert.match(j.failed, /tasks: 403/);
    assert.equal(commitmentHold(1, j)?.kind, "lookup_failed");
  });

  check("hold: the audit applies it on every list before nudges, sweeps and escalation", () => {
    const src = readFileSync(join(ROOT, "scripts", "battr-audit.mjs"), "utf8");
    const hold = src.indexOf('status: "held_upcoming"');
    assert.ok(hold > 0, "the hold sets its own status");
    assert.ok(hold < src.indexOf("// 5a. nudge"), "before the nudges");
    assert.ok(hold < src.indexOf("// 5b. sweep"), "before the sweeps");
    assert.ok(hold < src.indexOf("// 5d. ESCALATION DIGEST"), "before the escalation");
    assert.ok(src.indexOf("const liveResults = results.filter((r) => r.liveStage)") > hold, "live-stage leads are split out after the hold");
    assert.equal(rules.holdOnUpcomingCommitment, true);
  });
}

{
  const NOW2 = Date.parse("2026-12-15T18:00:00Z");
  const ago2 = (n) => new Date(NOW2 - n * DAY_MS).toISOString();
  const combined = lists.find((l) => l.audit_type === "combined_contact_lists");
  const person = (id, stage, quietDays, stampDaysAgo = null) =>
    normalizeContact(
      { id, name: `Test ${id}`, created: ago2(90), assignedUserId: 13, assignedTo: "Kenny Chung", stage, source: "Zillow Preferred", tags: [], ...(stampDaysAgo !== null ? { customBattrAtRiskSince: ago2(stampDaysAgo).slice(0, 10) } : {}) },
      buildTouchIndex({ calls: [{ personId: id, created: ago2(quietDays), isIncoming: false }], texts: [], emails: [] }).get(id),
      { atRiskSince: "customBattrAtRiskSince" }
    );

  check("Met with Customer: at risk is nudged, neglected goes to the escalation digest, and it is never swept", () => {
    const recs = classifyLiveStages([person(1, "Met with Customer", 6), person(2, "Met with Customer", 20, 5), person(3, "Met with Customer", 2)], rules, NOW2, { combined });
    assert.deepEqual(recs.map((r) => r.status), ["at_risk", "neglected", "compliant"]);
    assert.ok(recs.every((r) => r.liveStage), "marked live-stage, so the sweep never sees them");
    assert.equal(escalates(recs[1], rules), true);
    const digest = buildEscalationDigest([recs[1]], rules, { auditDay: "2026-12-15" });
    assert.equal(digest.to.name, "Robby Mendoza");
    assert.equal(digest.stages[0].stage, "Met with Customer");
    assert.match(renderEscalationText(digest), /MET WITH CUSTOMER \(1\)/);
    assert.match(renderEscalationHtml(digest), /people\/view\/2/);
    // Never a sweep: not a member of the combined list, by id or by stage.
    assert.ok(!memberListsOf(combinedWithMembers(combined, extraMemberIds(rules, true))).ids.some((id) => recs.some((r) => r.source_list_ids.includes(id))));
    const src = readFileSync(join(ROOT, "scripts", "battr-audit.mjs"), "utf8");
    assert.ok(src.indexOf("results = results.filter((r) => !r.liveStage)") < src.indexOf("const sweepOnPaper"), "live-stage leads leave the sweep population first");
  });

  check("live stages: every stage Mike named escalates on its own clock; Closed stays report-only", () => {
    const want = { "Met with Customer": [5, 8], "Showing Homes": [3, 6], "Submitting Offers": [2, 5], "Listing Agreement": [10, 13], "Active Listing": [10, 13], "Under Contract": [10, 13] };
    const got = Object.fromEntries(liveStageLists(rules).map((l) => [l.live.stage, [l.live.atRiskDays, l.live.neglectedDays]]));
    assert.deepEqual(got, want);
    assert.ok(!Object.keys(got).includes("Closed"));
    assert.equal(classifyLiveStages([person(9, "Closed", 200, 10)], rules, NOW2, { combined }).length, 0, "Closed is never nudged or escalated");
    const showing = classifyLiveStages([person(4, "Showing Homes", 4), person(5, "Showing Homes", 7, 2)], rules, NOW2, { combined });
    assert.deepEqual(showing.map((r) => r.status), ["at_risk", "neglected"]);
    // The report-only Current & Upcoming Clients list is unchanged.
    const cuc = listById(1149);
    assert.equal(cuc.report_only, true);
    assert.ok(!memberListsOf(combinedWithMembers(combined, extraMemberIds(rules, true))).ids.includes(1149));
  });

  check("live stages: a neglected lead must have been warned first; unwarned it is only at risk", () => {
    const [r] = classifyLiveStages([person(6, "Under Contract", 40)], rules, NOW2, { combined });
    assert.equal(r.status, "at_risk");
  });

  check("Appointment Set: 4 / 7, swept with the team lists from the start date; with the switch off it is nudge-only", () => {
    assert.equal(rules.appointmentSetSweeps, true);
    assert.equal(rules.appointmentSetEscalates, false, "escalation for Appointment Set is off by default");
    assert.deepEqual(extraMemberIds(rules, true), [1160, 1163, 1165]);
    assert.deepEqual(extraMemberIds(rules, false), [1163, 1165], "blank-timeframe lists are not gated on the live-stage start date");
    const run = runCombinedList([person(7, "Appointment Set", 9, 4), person(8, "Appointment Set", 5)], combinedWithMembers(combined, [1160]), NOW2);
    assert.deepEqual(run.records.map((r) => r.status), ["neglected", "at_risk"]);
    assert.ok(!liveStageLists(rules).some((l) => l.live.stage === "Appointment Set"), "while it sweeps it is not a live-stage list");
    assert.ok(!memberListsOf(combined).ids.includes(1160), "the configured list itself is not mutated");
    const off = { ...rules, appointmentSetSweeps: false };
    assert.deepEqual(extraMemberIds(off, true), [1163, 1165], "turning Appointment Set off leaves the blank-timeframe lists on");
    const appt = liveStageLists(off).find((l) => l.live.stage === "Appointment Set");
    assert.deepEqual([appt.live.atRiskDays, appt.live.neglectedDays, appt.live.escalates], [4, 7, false]);
    const [n] = classifyLiveStages([person(7, "Appointment Set", 9, 4)], off, NOW2, { combined });
    assert.equal(n.liveStage, true, "nudge-only: never in the sweep population");
    assert.equal(escalates(n, off), false);
    const offEsc = { ...off, appointmentSetEscalates: true };
    const [m] = classifyLiveStages([person(7, "Appointment Set", 9, 4)], offEsc, NOW2, { combined });
    assert.equal(escalates(m, offEsc), true, "the escalation switch is read when the stage is classified");
  });

  check("live stages: start date gate, and an env override for previews", () => {
    assert.equal(rules.liveStageActionsStartOn, "2026-12-12");
    assert.equal(liveStageActionsOn(rules, "2026-12-11", {}), false);
    assert.equal(liveStageActionsOn(rules, "2026-12-12", {}), true);
    assert.equal(liveStageActionsOn(rules, "2026-12-10", { BATTR_LIVE_STAGE_ACTIONS_START_ON: "2026-12-10" }), true);
  });

  check("live-stage nudges: own nightly batch, most overdue first, per-agent limit shared with team-list nudges", () => {
    const L = (id, owner, days, atRiskDays = 5) => ({ id, owner, daysSinceTouch: days, liveClock: { atRiskDays } });
    const main = Array.from({ length: 8 }, (_, i) => L(100 + i, "Agent A", 20));
    const plan = planLiveNudges([L(1, "Agent A", 30), L(2, "Agent A", 29), L(3, "Agent A", 28), L(4, "Agent B", 6)], { mainSend: main, perAgent: 10, batch: 25 });
    assert.deepEqual([...plan.sendIds].sort(), [1, 2, 4]);
    assert.match(plan.held[0].holdReason, /shared with team-list nudges/);
    const capped = planLiveNudges(Array.from({ length: 30 }, (_, i) => L(i, `Agent ${i % 10}`, 10 + i)), { perAgent: 10, batch: 25 });
    assert.equal(capped.send.length, 25);
    assert.equal(capped.send[0].id, 29, "most overdue first");
  });

  check("escalation digest: grouped by stage, every count shown, at most the row cap listed", () => {
    const recs = Array.from({ length: 60 }, (_, i) => ({ id: i + 1, name: `Fake Client ${i + 1}`, owner: "Nicole Miller", stage: i % 2 ? "Showing Homes" : "Under Contract", daysSinceTouch: 10 + i, source: "Zillow", status: "neglected", liveStage: true }));
    const d = buildEscalationDigest(recs, rules, { auditDay: "2026-12-15" });
    assert.equal(d.total, 60);
    assert.equal(d.shownCount, 50);
    assert.deepEqual(d.stages.map((s) => s.stage), ["Showing Homes", "Under Contract"], "in the configured stage order");
    assert.deepEqual(d.stages.map((s) => s.total), [30, 30]);
    assert.ok(d.stages.flatMap((s) => s.shown).every((r) => r.daysSinceTouch >= 20), "the most overdue are the ones listed");
    assert.match(renderEscalationText(d), /The 50 most overdue are listed below \(of 60\)/);
    assert.match(escalationSubject(d), /^60 clients/);
  });

  check("agent email: a live-stage client past the line is never threatened with a pond, and names who was told", () => {
    const base = { ownerId: 11, owner: "Nicole Miller", contact: { owner_group_ids: [] }, source: "Zillow" };
    const [d] = buildAgentDigests(
      [
        { ...base, id: 1, name: "Fake Showing", status: "neglected", liveStage: true, daysSinceTouch: 9 },
        { ...base, id: 2, name: "Fake Met", status: "at_risk", liveStage: true, daysSinceTouch: 6 },
      ],
      { rules, auditDay: "2026-12-15", sweepsStartOn: rules.sweepsStartOn }
    );
    assert.equal(d.neglected.length, 0);
    assert.equal(d.escalated.length, 1);
    assert.equal(d.atRisk.length, 1);
    const text = renderDigestText(d);
    assert.match(text, /CLIENTS PAST THE FOLLOW-UP LINE \(1\)/);
    assert.match(text, /never moved to a pond/);
    assert.match(text, /Robby Mendoza has been sent the list/);
    assert.doesNotMatch(text, /WAY OVERDUE/);
    assert.match(renderDigestHtml(d), /Clients past the follow-up line/);
    assert.match(digestSubject(d), /^2 of your leads/);
  });

  check("docs: the 10 Dec 2026 rules are written down as Mike's", () => {
    const doc = readFileSync(join(ROOT, "docs", "battr-rules.md"), "utf8");
    assert.match(doc, /10 Dec 2026/);
    assert.match(doc, /holdOnUpcomingCommitment/);
    assert.match(doc, /liveStageActionsStartOn/);
    assert.match(doc, /escalationStages/);
    assert.match(doc, /soiNoTimeframe/);
    assert.match(doc, /SOI agents only/);
  });
}

console.log("\nSOI agents only — company-provided leads are nudged, then swept");

{
  const NOW2 = Date.parse("2026-12-15T18:00:00Z");
  const ago2 = (n) => new Date(NOW2 - n * DAY_MS).toISOString();
  const combined = lists.find((l) => l.audit_type === "combined_contact_lists");
  const person = (id, { stage = "Nurture", owner = "Angel Angelov", userId = 21, quiet = 40, stampDaysAgo = null, source = "Zillow Preferred", timeframeId, timeframe, tags = [], pondId = null } = {}) =>
    normalizeContact(
      {
        id,
        name: `Fake Lead ${id}`,
        created: ago2(120),
        assignedUserId: userId,
        assignedTo: owner,
        stage,
        source,
        tags,
        ...(timeframeId !== undefined ? { timeframeId } : {}),
        ...(timeframe !== undefined ? { timeframe } : {}),
        ...(pondId ? { assignedPondId: pondId } : {}),
        ...(stampDaysAgo !== null ? { customBattrAtRiskSince: ago2(stampDaysAgo).slice(0, 10) } : {}),
      },
      buildTouchIndex({ calls: [{ personId: id, created: ago2(quiet), isIncoming: false }], texts: [], emails: [] }).get(id),
      { atRiskSince: "customBattrAtRiskSince" }
    );
  const classified = (c) => classifySoiCompanyLeads([c], rules, NOW2, { combined });
  const statusOf = (c) => classified(c)[0]?.status ?? null;

  check("SOI clocks: no-timeframe is 30/33, live stages are 7/10, and the team clocks are untouched", () => {
    assert.deepEqual(rules.soiNoTimeframe, {
      stages: ["Nurture", "Spoke with Customer"],
      alsoStages: ["B - Warm 3-6 Months", "Renter - future buyer"],
      atRiskDays: 30,
      neglectedDays: 33,
    });
    for (const kept of ["Sphere", "Commercial", "Referred Out", "Bad Number", "Recruiting", "Closed"]) {
      assert.ok(!rules.soiNoTimeframe.stages.includes(kept) && !rules.soiNoTimeframe.alsoStages.includes(kept), `${kept} is not on the 30/33 clock`);
      assert.ok(!rules.soiLiveStages.stages.includes(kept), `${kept} is not on the 7/10 clock`);
    }
    assert.deepEqual([rules.soiLiveStages.atRiskDays, rules.soiLiveStages.neglectedDays], [7, 10]);
    assert.deepEqual(rules.soiLiveStages.stages, ["Met with Customer", "Showing Homes", "Submitting Offers", "Listing Agreement", "Active Listing", "Under Contract"]);
    assert.ok(!rules.soiLiveStages.stages.includes("Closed"));
    assert.deepEqual(
      rules.escalationStages.map((s) => [s.stage, s.atRiskDays, s.neglectedDays]),
      [
        ["Met with Customer", 5, 8],
        ["Showing Homes", 3, 6],
        ["Submitting Offers", 2, 5],
        ["Listing Agreement", 10, 13],
        ["Active Listing", 10, 13],
        ["Under Contract", 10, 13],
      ]
    );
    assert.equal(soiNoTimeframeList(rules).id, SOI_NO_TIMEFRAME_LIST_ID);
    assert.equal(soiLiveList(rules).id, SOI_LIVE_LIST_ID);
    for (const id of [SOI_NO_TIMEFRAME_LIST_ID, SOI_LIVE_LIST_ID]) {
      assert.ok(!PROFILE_MEMBER_IDS.battr.includes(id));
      assert.ok(!PROFILE_MEMBER_IDS.extended.includes(id));
    }
    assert.equal(rules.soiCleanupUntil, "2026-12-26");
    assert.equal(rules.maxNudgesPerAgentPerNight, 10, "team nudge cap stays");
    assert.equal(rules.maxSweepsPerRun, 30, "team sweep cap stays");
    assert.equal(rules.maxSweepsPerAgentPerNight, 10);
    assert.equal(rules.maxSweepsPerPond, 25);
    assert.equal(rules.maxLiveStageNudgesPerNight, 25, "team live-stage batch stays");
    assert.ok(rules.maxNudgeBacklog < 476, "the team nudge ceiling is still below the SOI backlog");
  });

  check("the SOI cleanup is on through 2026-12-26 and off the next audit day", () => {
    assert.equal(soiCleanupOn(rules, "2026-12-17"), true);
    assert.equal(soiCleanupOn(rules, "2026-12-26"), true, "the end date is included");
    assert.equal(soiCleanupOn(rules, "2026-12-27"), false);
    assert.equal(soiCleanupOn(rules, "2026-12-26", { BATTR_SOI_CLEANUP_UNTIL: "2026-12-20" }), false, "an env override can end it early");
    assert.equal(soiCleanupOn({ soiCleanupUntil: null }, "2026-12-17", {}), false);
    const quiet = person(4, { quiet: 40, stampDaysAgo: 5 });
    assert.equal(classified(quiet).length, 1, "Dec 15, inside the window, still classifies");
    assert.equal(classifySoiCompanyLeads([quiet], rules, NOW2, { combined, auditDay: "2026-12-27" }).length, 0, "the day after the end date classifies nobody");
    assert.equal(classifySoiCompanyLeads([quiet], rules, NOW2, { combined, auditDay: "2026-12-26" }).length, 1);
    const doc = readFileSync(join(ROOT, "docs", "battr-rules.md"), "utf8");
    assert.match(doc, /soiCleanupUntil/);
    assert.match(doc, /active through 2026-12-26/);
    assert.match(doc, /2026-12-27/);
  });

  check("SOI no-timeframe: blank or No Plans, Nurture or Spoke, nudge past 30 and sweep past 33 once warned", () => {
    assert.equal(statusOf(person(1, { quiet: 29 })), "compliant");
    assert.equal(statusOf(person(2, { quiet: 31 })), "at_risk");
    assert.equal(statusOf(person(3, { quiet: 40 })), "at_risk", "unwarned is not sweepable");
    assert.equal(statusOf(person(4, { quiet: 34, stampDaysAgo: 5 })), "neglected");
    assert.equal(statusOf(person(5, { quiet: 33, stampDaysAgo: 5 })), "at_risk", "the line is more than 33 days");
    assert.equal(statusOf(person(6, { stage: "Spoke with Customer", quiet: 31 })), "at_risk");
    assert.equal(statusOf(person(7, { timeframeId: 5, quiet: 40, stampDaysAgo: 5 })), "neglected", "No Plans counts as no timeframe");
    assert.equal(classified(person(8, { timeframeId: 1, quiet: 40, stampDaysAgo: 5 })).length, 0, "a real timeframe stays on the timeframe lists");
    assert.equal(classified(person(9, { stage: "Spoke with Customer", timeframe: "0-3 Months", quiet: 40, stampDaysAgo: 5 })).length, 0);
    const swept = classified(person(4, { quiet: 34, stampDaysAgo: 5 }))[0];
    assert.equal(swept.soiSweep, true);
    assert.equal(swept.soiKind, "no-timeframe");
    assert.notEqual(swept.liveStage, true);
    assert.equal(escalates(swept, rules), false);
  });

  check("SOI 30/33 also covers B - Warm 3-6 Months and Renter - future buyer; Sphere, Commercial, Referred Out, Bad Number, Recruiting and Closed are never touched", () => {
    for (const stage of ["B - Warm 3-6 Months", "Renter - future buyer"]) {
      assert.equal(statusOf(person(30, { stage, quiet: 31, timeframeId: 1 })), "at_risk", `${stage} is on the clock even with a timeframe`);
      assert.equal(statusOf(person(31, { stage, quiet: 29 })), "compliant", stage);
      const swept = classified(person(32, { stage, quiet: 40, stampDaysAgo: 5 }))[0];
      assert.equal(swept?.status, "neglected", stage);
      assert.equal(swept?.soiKind, "no-timeframe");
      assert.equal(escalates(swept, rules), false);
      assert.equal(classified(person(33, { stage, owner: "Kenny Chung", userId: 13, quiet: 40, stampDaysAgo: 5 })).length, 0, `a team agent's ${stage} lead is not on this clock`);
    }
    const sphereList = listById(1146);
    assert.equal(sphereList.report_only, true, "Sphere & Past Clients still only reports");
    assert.ok(!memberListsOf(combined).ids.includes(1146));
    for (const stage of ["Sphere", "Commercial", "Referred Out", "Bad Number", "Recruiting", "Closed"]) {
      const recs = classified(person(40, { stage, quiet: 200, stampDaysAgo: 10, source: "Zillow Preferred" }));
      assert.equal(recs.length, 0, `${stage} is never classified for an SOI nudge or sweep`);
      const live = classifyLiveStages([person(41, { stage, quiet: 200, stampDaysAgo: 10, owner: "Angel Angelov" })], rules, NOW2, { combined });
      assert.equal(live.length, 0, `${stage} is not a live-stage escalation either`);
      assert.equal(runCombinedList([person(42, { stage, quiet: 200, stampDaysAgo: 10 })], combined, NOW2).records.length, 0, `${stage} is not on the team sweep lists`);
    }
    const commercialSource = classified(person(43, { stage: "Nurture", source: "Commercial", quiet: 40, stampDaysAgo: 5 }));
    assert.equal(commercialSource[0]?.status, "excluded", "the Commercial lead source stays in the never-swept bucket");
  });

  check("SOI live stages sweep at 7/10; a team agent on the same stage still escalates and is never swept", () => {
    const soiEarly = person(10, { stage: "Showing Homes", quiet: 4, owner: "Liza Rivera" });
    assert.equal(statusOf(soiEarly), "compliant", "4 quiet days is inside the 7-day SOI clock");
    assert.equal(classifyLiveStages([soiEarly], rules, NOW2, { combined }).length, 0, "an SOI live stage is not on the escalate path");
    assert.equal(statusOf(person(11, { stage: "Showing Homes", quiet: 8, owner: "Liza Rivera" })), "at_risk");
    assert.equal(statusOf(person(12, { stage: "Showing Homes", quiet: 12, stampDaysAgo: 4, owner: "Liza Rivera" })), "neglected");
    assert.equal(statusOf(person(13, { stage: "Showing Homes", quiet: 12, owner: "Liza Rivera" })), "at_risk", "unwarned");
    for (const stage of rules.soiLiveStages.stages) {
      const rec = classified(person(20, { stage, quiet: 12, stampDaysAgo: 4, owner: "Tamika Rutledge" }))[0];
      assert.equal(rec?.status, "neglected", stage);
      assert.equal(rec.soiKind, "live");
      assert.equal(escalates(rec, rules), false);
    }
    assert.equal(classified(person(14, { stage: "Closed", quiet: 200, stampDaysAgo: 10 })).length, 0, "Closed stays report-only");
    assert.equal(classifyLiveStages([person(14, { stage: "Closed", quiet: 200, stampDaysAgo: 10 })], rules, NOW2, { combined }).length, 0);

    const teamEarly = person(15, { stage: "Showing Homes", owner: "Kenny Chung", userId: 13, quiet: 4 });
    assert.equal(classified(teamEarly).length, 0);
    const teamRecs = classifyLiveStages([teamEarly], rules, NOW2, { combined });
    assert.equal(teamRecs[0].status, "at_risk", "team Showing Homes is still at risk after more than 3 days");
    assert.equal(teamRecs[0].liveStage, true);
    const teamLate = classifyLiveStages([person(16, { stage: "Met with Customer", owner: "Patty Cierley", quiet: 20, stampDaysAgo: 5 })], rules, NOW2, { combined });
    assert.equal(teamLate[0].status, "neglected");
    assert.equal(escalates(teamLate[0], rules), true);
    assert.equal(classified(person(16, { stage: "Met with Customer", owner: "Patty Cierley", quiet: 20, stampDaysAgo: 5 })).length, 0);

    const teamBlank = person(17, { owner: "Kenny Chung", quiet: 40, stampDaysAgo: 5 });
    assert.equal(classified(teamBlank).length, 0);
    assert.equal(runCombinedList([teamBlank], combined, NOW2).records.length, 0, "the configured six-list membership still excludes blank nurture");
    const teamCombined = combinedWithMembers(combined, extraMemberIds(rules, true));
    assert.equal(runCombinedList([teamBlank], teamCombined, NOW2).records[0]?.status, "neglected", "Team Agent blank nurture joins 1163");
    assert.equal(classifyForList(teamBlank, listById(1145), NOW2), "neglected");
    assert.equal(listById(1145).report_only, true);
    const teamPlans = person(23, { owner: "Jason Shawver", timeframeId: 5, quiet: 40, stampDaysAgo: 5 });
    assert.equal(classified(teamPlans).length, 0, "No Plans on a team agent is still not audited");
    assert.equal(classifyForList(teamPlans, listById(1145), NOW2), null);
    assert.equal(runCombinedList([teamPlans], teamCombined, NOW2).records.length, 0, "No Plans is not on 1163 or 1165");

    const appt = person(24, { stage: "Appointment Set", owner: "Susette Hein", quiet: 9, stampDaysAgo: 4 });
    assert.equal(classified(appt).length, 0, "Appointment Set is not on the SOI live-stage clock");
    const apptRun = runCombinedList([appt], combinedWithMembers(combined, extraMemberIds(rules, true)), NOW2);
    assert.equal(apptRun.records[0]?.status, "neglected", "an SOI agent's Appointment Set still sweeps with the team lists");
  });

  check("SOI rules skip a relationship source and a pond, and a DNC lead still goes to Missed Opportunities", () => {
    const relationship = classified(person(18, { source: "SOI", quiet: 40, stampDaysAgo: 5 }));
    assert.equal(relationship[0].status, "excluded", "a relationship source is never nudged or swept");
    assert.match(relationship[0].reason, /excluded by bucket\/group|protected source/);
    assert.equal(classified(person(19, { pondId: 11, quiet: 40, stampDaysAgo: 5 })).length, 0, "already in a pond");
    const dnc = classified(person(21, { quiet: 40, stampDaysAgo: 5, tags: ["DNC"] }))[0];
    assert.equal(dnc.status, "neglected");
    assert.equal(pondForSweep(dnc, rules, NOW2).pondName, "Missed Opportunities");
    const ordinary = classified(person(22, { quiet: 40, stampDaysAgo: 5 }))[0];
    assert.equal(pondForSweep(ordinary, rules, NOW2).pondName, "Shark Tank");
    assert.match(warningGraceHold(ordinary, ago2(1).slice(0, 10), rules, new Date(NOW2)), /sweeps wait at least 3 days/);
  });

  check("the SOI cleanup warns and sweeps the whole eligible set without using team caps", () => {
    const flood = Array.from({ length: 476 }, (_, i) => ({ id: i + 1, owner: rules.soiAgents[i % 10], daysSinceTouch: 40, soiSweep: true }));
    const dumped = planCaps(flood, {
      perAgent: 10,
      total: rules.maxNudgesPerNight,
      batch: rules.maxNudgesPerNight,
      ceiling: rules.maxNudgeBacklog,
      rank: (l) => l.daysSinceTouch,
    });
    assert.equal(dumped.tripped, true, "dropping the backlog into the team queue would freeze every nudge");
    const teamOnly = planCaps(
      Array.from({ length: 40 }, (_, i) => ({ id: 1000 + i, owner: "Kenny Chung", daysSinceTouch: 20 })),
      { perAgent: rules.maxSweepsPerAgentPerNight, total: rules.maxSweepsPerNight, batch: rules.maxSweepsPerRun, ceiling: Infinity, rank: (l) => l.daysSinceTouch ?? 0 }
    );
    assert.equal(teamOnly.send.length, 10, "a team agent is still capped at 10 sweeps");
    const src = readFileSync(join(ROOT, "scripts", "battr-audit.mjs"), "utf8");
    assert.match(src, /classifySoiCompanyLeads/);
    assert.match(src, /soiCleanupOn/);
    assert.match(src, /results = results.filter\(\(r\) => !r\.soiSweep\)/);
    assert.match(src, /const teamSweepPopulation = neglected/);
    assert.match(src, /const sweepOnPaper = teamSweepPopulation\.filter\(sweepReady\)/);
    assert.match(src, /const soiSweepReady = soiSweepPopulation\.filter\(sweepReady\)/);
    assert.match(src, /orderForCaps\(teamSweepPopulation,/);
    assert.match(src, /const soiOrdered = orderForCaps\(soiSweepPopulation,/);
    assert.match(src, /SOI cleanup swept/);
    assert.doesNotMatch(src, /counts\.sent \+= 1;[\s\S]{0,80}soiSwept/, "SOI sweeps are not added to the team batch counter");
    assert.doesNotMatch(src, /planLiveNudges\(soiEligible/);
    assert.doesNotMatch(src, /maxSoiNoTimeframeNudgesPerNight|maxSoiLiveNudgesPerNight/);
    assert.ok(src.indexOf('results = results.filter((r) => !r.liveStage)') < src.indexOf("const sweepOnPaper"), "team live stages still leave before the sweep");
    assert.ok(src.indexOf("!r.soiSweep") < src.indexOf("const atRisk = results.filter"), "SOI leads are out of the team nudge queue");
    assert.match(src, /soiPlan\(soiEligible\("live"\)\)/);
    assert.match(src, /soiPlan\(soiEligible\("no-timeframe"\)\)/);
  });

  check("an SOI agent email lists every warning, with no silent cutoff", () => {
    const rows = Array.from({ length: 40 }, (_, i) => ({
      id: 5000 + i,
      name: `Fake Quiet ${i + 1}`,
      ownerId: 21,
      owner: "Angel Angelov",
      contact: { owner_group_ids: [] },
      source: "Zillow Preferred",
      status: i < 25 ? "at_risk" : "neglected",
      soiSweep: true,
      daysSinceTouch: 31 + i,
      stage: "Nurture",
    }));
    const [d] = buildAgentDigests(rows, { rules, auditDay: "2026-12-17", sweepsStartOn: rules.sweepsStartOn });
    assert.equal(d.atRisk.length, 25);
    assert.equal(d.neglected.length, 15);
    const text = renderDigestText(d);
    assert.match(text, /AT RISK \(25\)/);
    assert.match(text, /WAY OVERDUE \(15\)/);
    for (const row of rows) assert.ok(text.includes(row.name), row.name);
    const html = renderDigestHtml(d);
    assert.equal((html.match(/<li>/g) ?? []).length, 40);
    assert.equal((html.match(/<\/li>/g) ?? []).length, 40);
    assert.doesNotMatch(text, /more not listed|and \d+ more/i);
    assert.doesNotMatch(html, /more not listed|and \d+ more/i);
  });

  check("a sweepable SOI lead is way overdue in the agent email; a team live stage is still never threatened with a pond", () => {
    const base = {
      ownerId: 21,
      owner: "Angel Angelov",
      contact: { owner_group_ids: [], custom_fields: { fub: { customBattrAtRiskSince: "2026-12-10" } } },
      source: "Zillow Preferred",
    };
    const [soi] = buildAgentDigests(
      [{ ...base, id: 1, name: "Fake Quiet Nurture", status: "neglected", soiSweep: true, soiKind: "no-timeframe", daysSinceTouch: 40, stage: "Nurture", source_list_ids: [SOI_NO_TIMEFRAME_LIST_ID] }],
      { rules, auditDay: "2026-12-15", sweepsStartOn: rules.sweepsStartOn }
    );
    assert.equal(soi.neglected.length, 1);
    assert.equal(soi.escalated.length, 0);
    assert.match(renderDigestText(soi), /WAY OVERDUE/);
    assert.doesNotMatch(renderDigestText(soi), /never moved to a pond/);
    const team = { ownerId: 13, owner: "Kenny Chung", contact: { owner_group_ids: [] }, source: "Zillow Preferred" };
    const [esc] = buildAgentDigests(
      [{ ...team, id: 2, name: "Fake Team Met", status: "neglected", liveStage: true, daysSinceTouch: 20, stage: "Met with Customer" }],
      { rules, auditDay: "2026-12-15", sweepsStartOn: rules.sweepsStartOn }
    );
    assert.equal(esc.escalated.length, 1);
    assert.equal(esc.neglected.length, 0);
    assert.match(renderDigestText(esc), /never moved to a pond/);
    const section = renderSoiSweepSection({
      soiResults: [{ id: 1, soiKind: "no-timeframe", status: "neglected", stage: "Nurture", owner: "Angel Angelov", daysSinceTouch: 40 }],
      rules,
    });
    assert.match(section, /SOI agents — company leads/);
    assert.match(section, /\| 1 \| no-timeframe \| Nurture \| Angel Angelov \| 40 \| neglected \|/);
  });
}

// End-to-end: the engine, live, against fixtures with tasks, appointments and live stages.
{
  const NOW_E = "2026-12-15T18:00:00.000Z"; // Tue 10 AM PT: a sweep night after the live-stage start
  const origin = Date.parse(NOW_E);
  const agoE = (n) => new Date(origin - n * DAY_MS).toISOString();
  const stamp = (n) => agoE(n).slice(0, 10);
  const P = (id, stage, quiet, stampAgo = null) => ({
    person: lead({ id, name: `Fixture ${id}`, stage, created: agoE(60), assignedTo: "Kenny Chung", assignedUserId: 13, ...(stampAgo !== null ? { customBattrAtRiskSince: stamp(stampAgo) } : {}) }),
    call: { personId: id, created: agoE(quiet), isIncoming: false },
  });
  const fx = [
    P(201, "Appointment Set", 20, 5), // neglected, warned → swept like the team lists
    P(202, "Appointment Set", 20, 5), // neglected, but an appointment in two days → held
    P(203, "Met with Customer", 20, 5), // neglected → escalation, never swept
    P(204, "Met with Customer", 6), // at risk, unwarned → live-stage nudge
    P(205, "Showing Homes", 10, 4), // neglected → escalation
    P(206, "Lead", 12), // Warm Back Up at risk, open task due TODAY → held
    P(207, "Lead", 12), // at risk, task OVERDUE → still nudged
    P(208, "Lead", 12), // at risk, task in the future but COMPLETED → still nudged
    P(209, "Closed", 60, 30), // report-only
    P(210, "Under Contract", 20, 5), // neglected → escalation, never swept
  ];
  const extra = {
    people: fx.map((f) => f.person),
    calls: fx.map((f) => f.call),
    tasks: [
      { id: 1, personId: 206, dueDate: "2026-12-15", isCompleted: 0 },
      { id: 2, personId: 207, dueDate: "2026-12-14", isCompleted: 0 },
      { id: 3, personId: 208, dueDate: "2026-12-18", isCompleted: 1, completed: agoE(1) },
    ],
    appointments: [
      { id: 9, start: new Date(origin + 2 * DAY_MS).toISOString(), invitees: [{ userId: 11, personId: null }, { personId: 202 }] },
      { id: 8, start: agoE(3), invitees: [{ personId: 207 }] },
    ],
  };
  const envE = (port) => ({ FUB_API_KEY: "test-key", FUB_API_BASE: `http://127.0.0.1:${port}`, BATTR_LIVE: "true", BATTR_NOW: NOW_E, BATTR_LIVE_STAGE_ACTIONS_START_ON: "2026-12-12", RESEND_API_KEY: "" });
  const touchedIds = (writes) => new Set(writes.filter((w) => /^PUT \/people\/\d+/.test(w)).map((w) => Number(/people\/(\d+)/.exec(w)[1])));

  const fxs = fixtureServer({ now: NOW_E, extra });
  await new Promise((r) => fxs.server.listen(0, "127.0.0.1", r));
  try {
    const { stdout } = await runNightly(envE(fxs.server.address().port));
    // Debug aid, like BATTR_TEST_DUMP above.
    if (process.env.BATTR_TEST_DUMP_LIVE) writeFileSync(process.env.BATTR_TEST_DUMP_LIVE, stdout);
    const ids = touchedIds(fxs.writes);
    await check("e2e hold: a task due today and an upcoming appointment hold the lead; overdue and completed tasks do not", () => {
      assert.ok(!ids.has(206), "206 (task due today) is not nudged");
      assert.ok(!ids.has(202), "202 (appointment in two days) is not swept");
      assert.ok(ids.has(207), "207 (overdue task, past appointment) is nudged");
      assert.ok(ids.has(208), "208 (completed task) is nudged");
      assert.match(stdout, /## Held: upcoming task or appointment/);
      assert.match(stdout, /\| 206 \| .* \| open task due 2026-12-15 \(today\) \|/);
      assert.match(stdout, /\| 202 \| 📅 Appointment Set \| .* \| neglected \| appointment on 2026-12-17 \|/);
    });
    await check("e2e: Appointment Set is swept like the team lists; Met with Customer and the other live stages never are", () => {
      assert.ok(ids.has(201), "201 (Appointment Set, warned, neglected) is swept");
      assert.match(stdout, /\| Fixture 201 \| Kenny Chung \| Shark Tank \|/);
      assert.ok(!ids.has(203) && !ids.has(205) && !ids.has(210), "neglected live-stage clients are not touched");
      assert.ok(ids.has(204), "204 (Met with Customer, at risk) gets the agent nudge");
      assert.ok(!ids.has(209), "Closed is report-only");
      assert.match(stdout, /Appointment Set \(swept like the team lists, 4 \/ 7\):\*\* 0 at risk, 1 neglected, 1 held .*; 0 in tonight's team-list nudge batch, 1 in tonight's sweep batch; 1 swept tonight \(Shark Tank: 1\)/);
    });
    await check("e2e: the escalation digest to Robby lists the neglected live-stage clients by stage", () => {
      assert.match(stdout, /Escalation digest to Robby Mendoza:\*\* 3 lead\(s\) — digest was not sent \(RESEND_API_KEY is not set\)/);
      assert.match(stdout, /\| Met with Customer \| 1 \|/);
      assert.match(stdout, /\| Showing Homes \| 1 \|/);
      assert.match(stdout, /\| Under Contract \| 1 \|/);
      assert.match(stdout, /\| 203 \| Met with Customer \| Kenny Chung \| 20 \|/);
      assert.doesNotMatch(stdout, /\| 201 \| Appointment Set \|/, "Appointment Set escalation is off by default");
    });
  } finally {
    fxs.server.close();
  }

  const fxf = fixtureServer({ now: NOW_E, extra, failPaths: ["/tasks"] });
  await new Promise((r) => fxf.server.listen(0, "127.0.0.1", r));
  try {
    const { stdout } = await runNightly(envE(fxf.server.address().port));
    await check("e2e hold: a failed task read holds every lead the night would have acted on", () => {
      assert.equal(touchedIds(fxf.writes).size, 0, "nothing is nudged, stamped or swept");
      assert.match(stdout, /The task\/appointment read FAILED/);
      assert.match(stdout, /Escalation digest to Robby Mendoza:\*\* 0 lead/);
    });
  } finally {
    fxf.server.close();
  }
}

// End-to-end: SOI company leads sweep; the same shapes on a team agent do not.
{
  const NOW_S = "2026-12-15T18:00:00.000Z";
  const originS = Date.parse(NOW_S);
  const agoS = (n) => new Date(originS - n * DAY_MS).toISOString();
  const stampS = (n) => agoS(n).slice(0, 10);
  const row = (id, over, quiet, stampAgo = null) => ({
    person: lead({
      id,
      name: over.name,
      stage: over.stage ?? "Nurture",
      created: agoS(90),
      assignedTo: over.owner,
      assignedUserId: over.userId,
      source: over.source ?? "Zillow Preferred",
      tags: over.tags ?? [],
      ...(over.timeframeId !== undefined ? { timeframeId: over.timeframeId } : {}),
      ...(stampAgo !== null ? { customBattrAtRiskSince: stampS(stampAgo) } : {}),
    }),
    call: { personId: id, created: agoS(quiet), isIncoming: false },
  });
  const soiFx = [
    row(301, { name: "Fake Quiet Nurture", owner: "Angel Angelov", userId: 21 }, 40, 5),
    row(302, { name: "Fake Fresh Nurture", owner: "Angel Angelov", userId: 21, timeframeId: 5 }, 32),
    row(303, { name: "Fake Quiet Showing", owner: "Liza Rivera", userId: 22, stage: "Showing Homes" }, 14, 5),
    row(304, { name: "Fake Recent Showing", owner: "Liza Rivera", userId: 22, stage: "Showing Homes" }, 8),
    row(305, { name: "Fake Team Nurture", owner: "Kenny Chung", userId: 13 }, 40, 5),
    row(306, { name: "Fake Team Met", owner: "Kenny Chung", userId: 13, stage: "Met with Customer" }, 20, 5),
    row(307, { name: "Fake Closed Client", owner: "Angel Angelov", userId: 21, stage: "Closed" }, 80, 10),
    row(308, { name: "Fake Dnc Nurture", owner: "Nicole Miller", userId: 11, tags: ["DNC"] }, 40, 5),
    row(309, { name: "Fake Held Nurture", owner: "Nicole Miller", userId: 11 }, 40, 5),
    row(310, { name: "Fake Relationship", owner: "Angel Angelov", userId: 21, source: "SOI" }, 40, 5),
  ];
  const soiExtra = {
    people: soiFx.map((f) => f.person),
    calls: soiFx.map((f) => f.call),
    tasks: [{ id: 90, personId: 309, dueDate: "2026-12-15", isCompleted: 0 }],
    appointments: [],
  };
  const soiSrv = fixtureServer({ now: NOW_S, extra: soiExtra });
  await new Promise((r) => soiSrv.server.listen(0, "127.0.0.1", r));
  try {
    const { stdout } = await runNightly({
      FUB_API_KEY: "test-key",
      FUB_API_BASE: `http://127.0.0.1:${soiSrv.server.address().port}`,
      BATTR_LIVE: "true",
      BATTR_NOW: NOW_S,
      BATTR_LIVE_STAGE_ACTIONS_START_ON: "2026-12-12",
      RESEND_API_KEY: "",
    });
    const ids = new Set(soiSrv.writes.filter((w) => /^PUT \/people\/\d+/.test(w)).map((w) => Number(/people\/(\d+)/.exec(w)[1])));
    await check("e2e SOI: no-timeframe and live stages are nudged or swept; a team agent's blank nurture sweeps on 1163; Closed is not", () => {
      assert.ok(ids.has(301), "warned no-timeframe nurture is swept");
      assert.match(stdout, /\| Fake Quiet Nurture \| Angel Angelov \| Shark Tank \|/);
      assert.ok(ids.has(302), "No Plans nurture past 30 days is nudged");
      assert.doesNotMatch(stdout, /\| Fake Fresh Nurture \|/);
      assert.ok(ids.has(303), "warned live stage past 10 days is swept");
      assert.match(stdout, /\| Fake Quiet Showing \| Liza Rivera \| Shark Tank \|/);
      assert.ok(ids.has(304), "live stage past 7 days is nudged");
      assert.doesNotMatch(stdout, /\| Fake Recent Showing \|/);
      assert.ok(ids.has(305), "a team agent's warned blank nurture is swept on 1163");
      assert.match(stdout, /\| Fake Team Nurture \| Kenny Chung \| Shark Tank \|/);
      assert.ok(!ids.has(306), "a team agent's live stage is not swept");
      assert.match(stdout, /\| 306 \| Met with Customer \| Kenny Chung \| 20 \|/);
      assert.match(stdout, /\| Met with Customer \| >5d \/ >8d/);
      assert.ok(!ids.has(307), "Closed is report-only");
      assert.match(stdout, /\| Fake Dnc Nurture \| Nicole Miller \| Missed Opportunities \|/);
      assert.ok(!ids.has(309), "an upcoming task holds the lead");
      assert.match(stdout, /\| 309 \|/);
      assert.ok(!ids.has(310), "a relationship source is not swept");
      assert.match(stdout, /## SOI agents — company leads/);
      assert.match(stdout, /\| 301 \| no-timeframe \| Nurture \| Angel Angelov \|/);
      assert.doesNotMatch(stdout, /\| 305 \| no-timeframe \|/, "a team agent's blank nurture is not on the SOI path");
      assert.doesNotMatch(stdout, /\| 306 \| no-timeframe \|/);
    });
  } finally {
    soiSrv.server.close();
  }
}

console.log(`\n${passed} checks passed${process.exitCode ? " — with failures above" : ""}\n`);

// ─── Reactivated Ylopo leads: match Battr (Mike, 6 Oct 2026) ─────────────────
{
  const R3 = (await import("./rules.mjs")).rules;
  const DAYMS = 86_400_000;
  const NOW = Date.parse("2026-10-06T02:00:00Z");
  const ago = (d) => new Date(NOW - d * DAYMS).toISOString();
  const monthly = lists.find((l) => l.name.includes("Monthly Nurture"));
  const person = (extra = {}) => ({
    id: 9, name: "Y", assignedUserId: 5, assignedTo: "A", source: "Ylopo", stage: "Nurture", timeframeId: 3,
    created: ago(400), tags: ["Ylopo_Reactivated"], ...extra,
  });
  const touch = { lastOutbound: NOW - 40 * DAYMS, lastInbound: 0 };

  check("ylopo: a reactivated lead with a recent inbox-app message is worked, and says why", () => {
    assert.equal(R3.ylopoReactivatedInboxCountsAsTouch, true);
    assert.equal(classifyForList(normalizeContact(person(), touch, {}), monthly, NOW), "at_risk", "no message: still at risk");
    const c = normalizeContact(person({ lastSentInboxAppMessage: ago(4) }), touch, {});
    assert.equal(classifyForList(c, monthly, NOW), "compliant");
    assert.equal(c.touch_via, "ylopo inbox");
  });

  check("ylopo: the tag gates it — the same message on any other lead counts for nothing", () => {
    const c = normalizeContact(person({ tags: ["Import"], lastSentInboxAppMessage: ago(4) }), touch, {});
    assert.equal(classifyForList(c, monthly, NOW), "at_risk");
    assert.equal(c.touch_via, null);
  });

  check("ylopo: an old message does not rescue a lead, and a newer call takes the credit", () => {
    assert.equal(classifyForList(normalizeContact(person({ lastSentInboxAppMessage: ago(60) }), touch, {}), monthly, NOW), "at_risk");
    const c = normalizeContact(person({ lastSentInboxAppMessage: ago(4) }), { lastOutbound: NOW - 1 * DAYMS, lastInbound: 0 }, {});
    assert.equal(c.touch_via, null);
  });
}


// ─── Zillow texts count as a phone-call-equivalent touch; Grokbot texts do not (Mike, 29 Nov 2026) ───
{
  const R4 = (await import("./rules.mjs")).rules;
  const DAYMS = 86_400_000;
  const NOW = Date.parse("2026-11-29T16:49:00Z");
  const ago = (d) => new Date(NOW - d * DAYMS).toISOString();
  const monthly = lists.find((l) => l.name.includes("Monthly Nurture"));
  // Synthetic stand-in for the Zillow Preferred / Zillow Connected shape (no real name).
  const zillow = (extra = {}) => ({
    id: 200001, name: "Z", assignedUserId: 93, assignedTo: "Agent A", source: "Zillow Preferred", stage: "Nurture", timeframeId: 3,
    created: ago(133), tags: ["Zillow Connected", "Buyer"], ...extra,
  });
  const quietTouch = { lastOutbound: NOW - 57 * DAYMS, lastInbound: 0 };

  check("zillow: a text sent through Zillow is a touch, equal to a phone call, and says why", () => {
    assert.equal(R4.zillowInboxCountsAsTouch, true);
    assert.equal(classifyForList(normalizeContact(zillow(), quietTouch, {}), monthly, NOW), "at_risk", "no message: still at risk (nudge)");
    const c = normalizeContact(zillow({ lastSentInboxAppMessage: ago(1) }), quietTouch, {});
    assert.equal(classifyForList(c, monthly, NOW), "compliant");
    assert.equal(c.touch_via, "zillow inbox");
    assert.equal(c.custom_fields.fub.system_lastCommunication, ago(1));
    assert.equal(c._touch.lastOutbound, Date.parse(ago(1)));
    assert.equal(c._touch.outVia, "zillow inbox");
  });

  check("zillow: a recent Zillow text also prevents a sweep of a warned, overdue lead", () => {
    const stamp = ago(20).slice(0, 10); // after the 57-day-old call, so the warning is still current
    const overdue = normalizeContact(zillow({ customBattrAtRiskSince: stamp }), quietTouch, {});
    assert.equal(classifyForList(overdue, monthly, NOW), "neglected", "no Zillow text: still sweepable");
    const rescued = normalizeContact(zillow({ lastSentInboxAppMessage: ago(1), customBattrAtRiskSince: stamp }), quietTouch, {});
    assert.equal(classifyForList(rescued, monthly, NOW), "compliant");
  });

  check("zillow: only Zillow-connected leads — the same message on any other lead counts for nothing", () => {
    const c = normalizeContact(zillow({ tags: ["Buyer"], lastSentInboxAppMessage: ago(1) }), quietTouch, {});
    assert.equal(classifyForList(c, monthly, NOW), "at_risk");
    assert.equal(c.touch_via, null);
  });

  check("zillow: an old message does not rescue a lead, and a newer call takes the credit", () => {
    assert.equal(classifyForList(normalizeContact(zillow({ lastSentInboxAppMessage: ago(60) }), quietTouch, {}), monthly, NOW), "at_risk");
    const c = normalizeContact(zillow({ lastSentInboxAppMessage: ago(4) }), { lastOutbound: NOW - 1 * DAYMS, lastInbound: 0 }, {});
    assert.equal(c.touch_via, null);
    assert.notEqual(c._touch.outVia, "zillow inbox");
  });

  check("zillow: an instant reply to a brand-new inquiry is not follow-up", () => {
    const created = ago(40);
    const instant = normalizeContact(zillow({ created, lastSentInboxAppMessage: new Date(Date.parse(created) + 30 * 60_000).toISOString() }), { lastOutbound: 0, lastInbound: 0 }, {});
    assert.equal(instant.touch_via, null, "30 minutes after the lead arrived");
    const later = normalizeContact(zillow({ created, lastSentInboxAppMessage: new Date(Date.parse(created) + 3 * 3600_000).toISOString() }), { lastOutbound: 0, lastInbound: 0 }, {});
    assert.equal(later.touch_via, "zillow inbox", "3 hours after is a person following up");
  });

  check("zillow: a Zillow text after an inbound call clears waiting-on-a-call-back, like a phone call", () => {
    const inboundAt = NOW - 5 * DAYMS;
    const c = normalizeContact(
      zillow({ lastSentInboxAppMessage: ago(1) }),
      { lastOutbound: 0, lastInbound: inboundAt },
      {},
    );
    assert.equal(findUnansweredInbound([{ id: c.id, contact: c }], 2, NOW).length, 0);
    const stillWaiting = normalizeContact(zillow(), { lastOutbound: 0, lastInbound: inboundAt }, {});
    assert.equal(findUnansweredInbound([{ id: stillWaiting.id, contact: stillWaiting }], 2, NOW).length, 1);
  });

  check("zillow: the rule is switchable, and the Summary reports how many leads it saves", () => {
    R4.zillowInboxCountsAsTouch = false;
    try {
      const c = normalizeContact(zillow({ lastSentInboxAppMessage: ago(1) }), quietTouch, {});
      assert.equal(classifyForList(c, monthly, NOW), "at_risk");
    } finally {
      R4.zillowInboxCountsAsTouch = true;
    }
    const src = readFileSync(join(ROOT, "scripts", "battr-audit.mjs"), "utf8");
    assert.match(src, /r\.status === "compliant" && r\.contact\?\.touch_via === "zillow inbox"/);
  });

  const person = (extra = {}) => ({
    id: 200002, name: "G", assignedUserId: 11, assignedTo: "Agent B", source: "Realtor.com", stage: "Nurture", timeframeId: 3,
    created: ago(200), tags: ["Buyer"], ...extra,
  });

  check("grokbot: an automated text is not a contact attempt — the lead stays at risk and still sweepable", () => {
    assert.equal(R4.grokbotTextDoesNotCountAsTouch, true);
    assert.deepEqual(R4.grokbotTextExternalLabels, ["Twilio / Grok"]);
    assert.deepEqual(R4.grokbotTextSystemNames, ["RolandTeamGrokTexting"]);
    const stamp = ago(20).slice(0, 10); // after the 57-day-old agent text, so the warning is still current
    const grokbot = buildTouchIndex({
      texts: [
        { personId: 200002, created: ago(57), isIncoming: false, userId: 11 },
        { personId: 200002, created: ago(1), isIncoming: false, externalLabel: "Twilio / Grok", isExternal: true },
      ],
    }, { textRules: R4 });
    const c = normalizeContact(person({ customBattrAtRiskSince: stamp }), grokbot.get(200002), {});
    assert.equal(Date.parse(c.custom_fields.fub.system_lastCommunication), NOW - 57 * DAYMS, "the Grokbot text does not move last communication");
    assert.equal(classifyForList(c, monthly, NOW), "neglected", "still sweepable");
    assert.equal(classifyForList(normalizeContact(person(), grokbot.get(200002), {}), monthly, NOW), "at_risk", "still nudged");
  });

  check("grokbot: a text marked with systemName RolandTeamGrokTexting is also ignored", () => {
    const idx = buildTouchIndex({
      texts: [
        { personId: 200002, created: ago(57), isIncoming: false, userId: 11 },
        { personId: 200002, created: ago(1), isIncoming: false, systemName: "RolandTeamGrokTexting" },
      ],
    }, { textRules: R4 });
    const c = normalizeContact(person(), idx.get(200002), {});
    assert.equal(classifyForList(c, monthly, NOW), "at_risk");
    assert.equal(Date.parse(c.custom_fields.fub.system_lastCommunication), NOW - 57 * DAYMS);
  });

  check("grokbot: a normal agent text still counts, and a later agent text rescues a lead that also got a Grokbot text", () => {
    assert.equal(isGrokbotAutomatedText({ isIncoming: false, userId: 11, externalLabel: null, systemName: null }, R4), false);
    assert.equal(isGrokbotAutomatedText({ isIncoming: false, systemName: "Texting Betty" }, R4), false, "Texting Betty is a different system and is not this rule");
    const idx = buildTouchIndex({
      texts: [
        { personId: 200002, created: ago(57), isIncoming: false, userId: 11 },
        { personId: 200002, created: ago(2), isIncoming: false, externalLabel: "Twilio / Grok" },
        { personId: 200002, created: ago(1), isIncoming: false, userId: 11 },
      ],
    }, { textRules: R4 });
    const c = normalizeContact(person({ customBattrAtRiskSince: "2026-10-01" }), idx.get(200002), {});
    assert.equal(classifyForList(c, monthly, NOW), "compliant");
    assert.equal(Date.parse(c.custom_fields.fub.system_lastCommunication), NOW - 1 * DAYMS);
  });

  check("grokbot: an inbound text from the lead still counts, even if it carried a Grokbot label", () => {
    assert.equal(isGrokbotAutomatedText({ isIncoming: true, externalLabel: "Twilio / Grok" }, R4), false);
    const idx = buildTouchIndex({
      texts: [{ personId: 200002, created: ago(1), isIncoming: true, externalLabel: "Twilio / Grok" }],
    }, { textRules: R4 });
    const c = normalizeContact(person(), idx.get(200002) ?? { lastOutbound: 0, lastInbound: 0 }, {});
    assert.equal(classifyForList(c, monthly, NOW), "compliant", "the lead writing back is a real conversation");
    assert.equal(idx.get(200002).lastInbound, Date.parse(ago(1)));
    assert.equal(idx.get(200002).lastOutbound ?? 0, 0);
  });

  check("grokbot: an automated text does not clear waiting-on-a-call-back; an agent text does", () => {
    const inboundAt = NOW - 5 * DAYMS;
    const baseCalls = [{ personId: 200002, created: new Date(inboundAt).toISOString(), isIncoming: true, duration: 0 }];
    const withBot = buildTouchIndex({
      calls: baseCalls,
      texts: [{ personId: 200002, created: ago(1), isIncoming: false, externalLabel: "Twilio / Grok" }],
    }, { textRules: R4 });
    assert.equal(findUnansweredInbound([{ id: 200002, contact: { _touch: withBot.get(200002) } }], 2, NOW).length, 1);
    const withAgent = buildTouchIndex({
      calls: baseCalls,
      texts: [{ personId: 200002, created: ago(1), isIncoming: false, userId: 11 }],
    }, { textRules: R4 });
    assert.equal(findUnansweredInbound([{ id: 200002, contact: { _touch: withAgent.get(200002) } }], 2, NOW).length, 0);
  });

  check("grokbot: the rule is switchable, and the detector is case-insensitive on the configured markers", () => {
    assert.equal(isGrokbotAutomatedText({ isIncoming: false, externalLabel: "twilio / grok" }, R4), true);
    assert.equal(isGrokbotAutomatedText({ isIncoming: false, systemName: "rolandteamgroktexting" }, R4), true);
    R4.grokbotTextDoesNotCountAsTouch = false;
    try {
      assert.equal(isGrokbotAutomatedText({ isIncoming: false, externalLabel: "Twilio / Grok" }, R4), false);
      const idx = buildTouchIndex({
        texts: [
          { personId: 200002, created: ago(57), isIncoming: false, userId: 11 },
          { personId: 200002, created: ago(1), isIncoming: false, externalLabel: "Twilio / Grok" },
        ],
      }, { textRules: R4 });
      const c = normalizeContact(person(), idx.get(200002), {});
      assert.equal(classifyForList(c, monthly, NOW), "compliant", "with the switch off, a Grokbot text would count");
    } finally {
      R4.grokbotTextDoesNotCountAsTouch = true;
    }
    const doc = readFileSync(join(ROOT, "docs", "battr-rules.md"), "utf8");
    assert.match(doc, /Grokbot texting mechanism/);
    assert.match(doc, /Twilio \/ Grok/);
  });
}


// ─── The single-lead live test (--only) ──────────────────────────────────────
{
  const src = readFileSync(join(ROOT, "scripts", "battr-audit.mjs"), "utf8");

  check("single-lead test: it can nudge the one lead and nothing else — never sweep, never email an agent", () => {
    assert.match(src, /else if \(arg\.startsWith\("--only="\)\) a\.only = Number\(arg\.slice\(7\)\) \|\| null;/);
    // The test gate needs a COMPLETE backfill, so it acts on the evidence a real night would.
    assert.match(src, /const testOverride = only !== null && backfillsComplete;/);
    assert.match(src, /if \(only !== null && lead\.id !== only\) continue;/, "every other lead is skipped in the nudge loop");
    assert.match(src, /sweepsAllowedToday && only === null\)/, "a test never sweeps");
    assert.match(src, /deliverDigests\(only === null \? digests : \[\]/, "a test emails no agent");
    assert.match(src, /if \(only === null\) appendComparisons/, "a test is not a night in the running record");
  });

  check("single-lead test: the nudge is logged with its note id so undo can reverse it, and undo still refuses a dry log", () => {
    assert.match(src, /noteId: created\?\.id \?\? null/);
    const fn = src.slice(src.indexOf("async function undo("), src.indexOf("// ---", src.indexOf("async function undo(")));
    assert.match(fn, /deleteNote\(nudge\.noteId\)/);
    assert.match(fn, /Object\.fromEntries\(nudge\.fields\.map\(\(f\) => \[f, null\]\)\)/, "the stamp comes off too — it is what arms a sweep");
    assert.ok(fn.indexOf("if (entry.dry)") < fn.indexOf("new FubClient"), "the dry-log refusal still comes first");
  });

  check("single-lead test: the workflow passes the lead id through and the client can delete a note", () => {
    const wf = readFileSync(join(ROOT, ".github", "workflows", "battr-audit.yml"), "utf8");
    assert.match(wf, /only_id:/);
    assert.match(wf, /format\('--only=\{0\}', inputs\.only_id\)/);
    const fubSrc = readFileSync(join(ROOT, "scripts", "battr", "fub.mjs"), "utf8");
    assert.match(fubSrc, /deleteNote\(noteId\) \{\s*return this\.request\("DELETE", `\/notes\/\$\{noteId\}`\);/);
  });
}

// ─── Run 9gwg (6 Oct): what the first single-lead dry run exposed ────────────
{
  const src = readFileSync(join(ROOT, "scripts", "battr-audit.mjs"), "utf8");

  check("single-lead test: no stage emails, so the test lead is not buried under 'held' rows", () => {
    assert.match(src, /const stageEmails = only !== null \? \[\] : buildStageEmails\(/);
  });

  check("ylopo self-check: only a lead we call WORKED can contradict Battr's stamp", () => {
    // Run 9gwg counted two stamped leads that were still at risk — a false alarm
    // that told Mike the rule was wrong. A lead the message did not save is not evidence.
    assert.match(src, /r\.status === "compliant" && r\.contact\?\.touch_via === "ylopo inbox"/);
  });
}


// ─── 28 Nov 2026: Eric's call-back notices, the sweep batch, DNC, the warning grace ──
console.log("\nUnit — 28 Nov 2026 fixes (Eric's notices, sweep batch, DNC, warning grace)");

check("email origin: campaignOrigin on every sent row is not proof of automation; FUB/Beacon one-offs are hand-sent", () => {
  // Shapes as FUB returned them for two of Eric's leads on 27 Nov 2026.
  assert.equal(emailOrigin({ userId: 59, status: "Sent", campaignOrigin: "FUB/Beacon", actionPlanId: null, emailTemplateId: null }), "manual");
  assert.equal(emailOrigin({ userId: 59, status: "Sent", campaignOrigin: "FUB/Beacon", emailTemplateId: 477 }), "automated", "a template is still automated");
  assert.equal(emailOrigin({ userId: 59, status: "Sent", campaignOrigin: "FUB Bulk" }), "automated");
  assert.equal(emailOrigin({ userId: 59, status: "Sent", campaignOrigin: "Follow Up Boss", emailTemplateId: 486, actionPlanId: 74 }), "automated");
});

check("email direction: FUB email rows carry status, not direction — a Received row is the lead writing in", () => {
  const index = new Map();
  const at = (d) => `2026-11-${d}T15:00:00Z`;
  foldEmailTouches(index, [
    { status: "Received", userId: 59, created: at(20) },
    { status: "Sent", userId: 59, campaignOrigin: "FUB/Beacon", created: at(24) },
  ], { personId: 7 });
  const t = index.get(7);
  assert.equal(new Date(t.lastInbound).toISOString().slice(0, 10), "2026-11-20", "the reply is inbound");
  assert.equal(new Date(t.lastOutbound).toISOString().slice(0, 10), "2026-11-24", "the agent's hand-written email is outbound");
  assert.ok(readInboundEmails([{ status: "Received", created: at(20) }]).latest > 0, "a Received row is inbound on the touch clock");
  assert.equal(readInboundEmails([{ status: "Received", created: at(20) }]).undirected, 0);
});

check("call-back check: an answered inbound call is a conversation; a 0-second AI transfer row is not the lead calling", () => {
  const now = Date.parse("2026-11-27T10:26:00Z");
  // Lead A, 12 Nov: Eric called (22s), the lead called back three minutes later and Eric took it (148s).
  const joe = buildTouchIndex({ calls: [
    { personId: 1, created: "2026-11-12T23:02:55Z", duration: 22, userName: "Eric Graham" },
    { personId: 1, created: "2026-11-12T23:05:23Z", isIncoming: true, duration: 148, userName: "Eric Graham" },
  ] });
  assert.equal(findUnansweredInbound([{ id: 1, contact: { _touch: joe.get(1) } }], 2, now).length, 0, "lead A is not waiting on a call back");
  // Lead B, 30 Sep: Remi's AI call, then a failed live transfer logged as a 0-second inbound call.
  const renees = buildTouchIndex({ calls: [
    { personId: 2, created: "2026-09-30T19:20:21Z", duration: 111, systemName: "Remi" },
    { personId: 2, created: "2026-09-30T19:21:48Z", isIncoming: true, systemName: "Remi", note: "Speculo AI Live Transfer\n\nStatus: Failed" },
  ] });
  assert.equal(renees.get(2).lastInbound, 0, "the AI transfer row is not an inbound contact");
  assert.equal(findUnansweredInbound([{ id: 2, contact: { _touch: renees.get(2) } }], 2, now).length, 0);
  // A real missed inbound call (0 seconds, no AI system) still lists the lead.
  const missed = buildTouchIndex({ calls: [
    { personId: 3, created: "2026-11-01T18:00:00Z", duration: 30 },
    { personId: 3, created: "2026-11-10T18:00:00Z", isIncoming: true, duration: 0 },
  ] });
  assert.equal(findUnansweredInbound([{ id: 3, contact: { _touch: missed.get(3) } }], 2, now).length, 1);
  assert.deepEqual(rules.aiCallSystems, ["Remi", "Speculo"]);
});

await check("call-back check: texts and hand-written emails are read lead by lead before a lead is listed", async () => {
  const now = Date.parse("2026-11-27T10:26:00Z");
  const call = (personId) => ({ personId, created: "2026-11-10T18:00:00Z", isIncoming: true, duration: 0 });
  const index = buildTouchIndex({ calls: [call(11), call(12), call(13), call(14)] });
  const results = [11, 12, 13, 14].map((id) => ({ id, name: `L${id}`, contact: { _touch: index.get(id) } }));
  const emails = {
    11: [{ status: "Sent", userId: 59, campaignOrigin: "FUB/Beacon", created: "2026-11-24T15:08:33Z" }], // Eric's hand-written email
    12: [{ status: "Sent", userId: 59, campaignOrigin: "Follow Up Boss", emailTemplateId: 486, actionPlanId: 74, created: "2026-11-24T15:00:00Z" }], // a drip
    13: [],
  };
  const texts = { 13: [{ created: "2026-11-20T18:00:00Z" }] }; // an outbound text
  const fub = {
    emailsForPerson: async (id) => { if (id === 14) throw new Error("boom"); return emails[id] ?? []; },
    textsForPerson: async (id) => texts[id] ?? [],
  };
  const out = await confirmUnansweredInbound(results, { fub, touchIndex: index, sinceIso: "2026-08-01", days: 2, now });
  const ids = out.unanswered.map((r) => r.id).sort();
  assert.deepEqual(ids, [12, 14], "a hand-written email (11) and a text (13) clear it; a drip (12) does not; an unreadable lead (14) stays listed");
  assert.equal(out.cleared, 2);
  assert.equal(out.failed.size, 1);
  const src = readFileSync(join(ROOT, "scripts", "battr-audit.mjs"), "utf8");
  assert.match(src, /await confirmUnansweredInbound\(results,/, "the audit confirms before listing");
});

check("agent email: a lead is listed once, and the subject adds up to the body (Eric, 27 Nov: '2 waiting, 2 need a call or text')", () => {
  const rec = (id, status, extra = {}) => ({ id, name: `L${id}`, owner: "Eric Graham", ownerId: 59, status, daysSinceTouch: 20, ...extra });
  const [eric] = buildAgentDigests([], { unanswered: [rec(1, "compliant", { waitingDays: 57 }), rec(2, "compliant", { waitingDays: 14 })] });
  assert.equal(digestSubject(eric), "2 leads waiting on a call back");
  const [mixed] = buildAgentDigests([rec(3, "at_risk"), rec(4, "neglected"), rec(5, "at_risk")], { unanswered: [rec(3, "at_risk", { waitingDays: 5 }), rec(4, "neglected", { waitingDays: 9 })] });
  assert.deepEqual(mixed.unanswered.map((r) => r.id), [3], "at risk AND waiting → listed under waiting only");
  assert.deepEqual(mixed.atRisk.map((r) => r.id), [5]);
  assert.deepEqual(mixed.neglected.map((r) => r.id), [4], "way overdue keeps its pond warning and is not repeated under waiting");
  assert.equal(digestSubject(mixed), "1 lead waiting on a call back, 2 more need a call or text");
  assert.match(renderDigestText(mixed), /hand-written email/);
});

check("sweeps are a batch, not a breaker (Mike, 28 Nov 2026): over the nightly number the most overdue go, the rest wait", () => {
  // 27 Nov 2026: 94 leads were on the would-be sweep list and the old breaker would have moved none.
  const agents = ["Patty", "Quetza", "Shantele", "Nik", "Anthony", "Sylvia", "Lynda", "Jason", "Misty", "Kenny"];
  const list = Array.from({ length: 94 }, (_, i) => ({ id: i + 1, owner: agents[i % agents.length], daysSinceTouch: 20 + i, name: `L${i}`, stage: "Nurture", source: "Zillow" }));
  const batch = Math.min(rules.maxSweepsPerNight, rules.maxSweepsPerRun);
  const plan = planCaps(list, { perAgent: rules.maxSweepsPerAgentPerNight, total: rules.maxSweepsPerNight, batch, ceiling: rules.maxSweepBacklog ?? Infinity, batchVerb: "swept", rank: (l) => l.daysSinceTouch });
  assert.equal(plan.tripped, false, "94 is a backlog, not a fault");
  assert.equal(plan.send.length, batch);
  assert.equal(plan.held.length, 94 - batch);
  for (const a of agents) assert.ok(plan.send.filter((l) => l.owner === a).length <= rules.maxSweepsPerAgentPerNight);
  assert.ok(Math.min(...plan.send.map((l) => l.daysSinceTouch)) >= Math.max(...plan.held.filter((h) => /waiting its turn/.test(h.holdReason)).map((l) => l.daysSinceTouch)), "most overdue first");
  assert.ok(plan.held.some((h) => /backlog is swept \d+ a night/.test(h.holdReason)), "the hold reason says swept, not warned");
  // The caps the decision kept.
  assert.equal(rules.maxSweepsPerNight, 50);
  assert.equal(rules.maxSweepsPerRun, 30);
  assert.equal(rules.maxSweepsPerPond, 25);
  assert.equal(rules.maxSweepsPerAgentPerNight, 10);
  assert.equal(rules.maxSweepBacklog, null, "no fault ceiling unless Mike sets one");
  const src = readFileSync(join(ROOT, "scripts", "battr-audit.mjs"), "utf8");
  assert.match(src, /batch: sweepBatch,/);
  assert.match(src, /orderForCaps\(teamSweepPopulation,/, "the capped sweep loop walks the team queue most overdue first, not a pre-cut batch");
});

check("the sweep line is a preview — never 'tonight' — until sweeping starts", () => {
  const base = { results: [], dry: true, profile: "battr", rules, auditDay: new Date("2026-11-28T20:00:00Z") };
  const plan = (onHold) => ({ send: [{ id: 1 }], held: [{ id: 2, holdReason: "waiting its turn" }], sendIds: new Set([1]), tripped: false, total: 2, nightsToClear: 2, batch: 30, onHold });
  const actionsFor = (onHold) => ({ swept: [], nudgePlan: { send: [], held: [], tripped: false, total: 0 }, sweepPlan: plan(onHold) });
  const before = renderParitySections({ ...base, actions: actionsFor(true) }).join("\n");
  assert.match(before, new RegExp(`Sweep preview for the first sweep night \\(${rules.sweepsStartOn}\\)`));
  assert.doesNotMatch(before, /Would-be sweeps tonight/);
  assert.match(before, /1 more wait for later sweep nights/);
  const after = renderParitySections({ ...base, actions: actionsFor(false) }).join("\n");
  assert.match(after, /Would-be sweeps tonight/);
  const src = readFileSync(join(ROOT, "scripts", "battr-audit.mjs"), "utf8");
  assert.match(src, /Battr preview: \$\{plan\.total\} sweeps would be eligible on the first sweep night/, "the ceiling email is a preview before the start date");
});

check("DNC-tagged leads are swept to Missed Opportunities (Mike, 30 Nov 2026), not skipped", () => {
  const r = (tags, days) => ({ tags, daysSinceTouch: days });
  assert.equal(rules.dncSweepsToPond, true);
  assert.equal(rules.dncSweepPond, "Missed Opportunities");
  assert.equal(isDncSweepExempt(r(["DNC REGISTERED"], 31), rules), false, "exemption yields to pond routing");
  assert.equal(hasDncTag(r(["y_dnc_registry_true"], 45), rules), true, "case-insensitive");
  assert.equal(hasDncTag(r(["DNC_Registered_Phone"], 100), rules), true);
  assert.equal(hasDncTag(r(["DNC"], 12), rules), true);
  assert.equal(hasDncTag(r(["NOTEXT", "Unsubscribed"], 90), rules), false, "text/email opt-outs are not DNC");
  assert.deepEqual(rules.dncSweepExemption.tags, ["DNC REGISTERED", "Y_DNC_REGISTRY_TRUE", "DNC_Registered_Phone", "DNC"]);
  assert.equal(rules.dncSweepExemption.minDaysSinceTouch, 30);

  // The 28 Nov exemption still works when the pond flag is off.
  const exemptRules = { ...rules, dncSweepsToPond: false };
  assert.equal(isDncSweepExempt(r(["DNC REGISTERED"], 31), exemptRules), true);
  assert.equal(isDncSweepExempt(r(["y_dnc_registry_true"], 45), exemptRules), true, "case-insensitive");
  assert.equal(isDncSweepExempt(r(["DNC REGISTERED"], 30), exemptRules), false, "more than 30 days, not 30");
  assert.equal(isDncSweepExempt(r(["NOTEXT", "Unsubscribed"], 90), exemptRules), false);
  assert.equal(isDncSweepExempt(r(["DNC"], 90), { ...exemptRules, dncSweepExemption: { ...rules.dncSweepExemption, enabled: false } }), false, "switchable");

  // Routing ignores age: a 3-day-old DNC lead still goes to Missed Opportunities, not Money Time.
  const young = { tags: ["DNC REGISTERED"], created: new Date(Date.now() - 3 * 86400000).toISOString() };
  assert.equal(pondForSweep(young, rules).pondName, "Missed Opportunities");
  assert.equal(pondForSweep(young, rules).rule, "dncSweepPond");
  assert.equal(pondForLead(young.created, rules).pondName, "Money Time", "age rule alone would have sent it to Money Time");
  const ordinary = { created: new Date(Date.now() - 3 * 86400000).toISOString() };
  assert.equal(pondForSweep(ordinary, rules).pondName, "Money Time", "non-DNC leads still follow age rules");
  assert.equal(dncSweepPondName(r(["DNC"], 10), rules), "Missed Opportunities");
  assert.equal(dncSweepPondName(r(["DNC"], 10), exemptRules), null);

  // The live FUB pond is named with an emoji; the configured name still matches it uniquely.
  assert.equal(matchPond([{ id: 11, name: "Missed Opportunities \u{1F62D}" }, { id: 20, name: "Shark Tank" }], "Missed Opportunities")?.id, 11);
  assert.equal(matchPond([{ id: 20, name: "Shark Tank" }], "Shark Tank")?.id, 20);
  assert.equal(matchPond([{ id: 1, name: "A" }, { id: 2, name: "AB" }], "A")?.id, 1, "exact match wins over a substring");
  assert.equal(matchPond([{ id: 1, name: "Foo Bar" }, { id: 2, name: "Foo Baz" }], "Foo"), null, "ambiguous substring matches neither");

  // The agent is told the lead will move to Missed Opportunities, in the way-overdue section.
  const [d] = buildAgentDigests(
    [{ id: 9, name: "D", owner: "A", ownerId: 1, status: "neglected", tags: ["DNC REGISTERED"], daysSinceTouch: 40 }],
    { rules, sweepsStartOn: "2026-12-01", auditDay: "2026-11-30" }
  );
  assert.equal(d.neglected.length, 1);
  assert.equal(d.atRisk.length, 0);
  assert.equal(d.neglected[0].pondName, "Missed Opportunities");
  assert.match(pondSentence(d), /Missed Opportunities/);
  assert.match(renderDigestText(d), /Missed Opportunities/);
  assert.doesNotMatch(renderDigestText(d), /the team pond/);

  // The 28 Nov exemption listing still works when the flag is off.
  const [exemptDigest] = buildAgentDigests([{ id: 9, name: "D", owner: "A", ownerId: 1, status: "neglected", dncExempt: true }], {});
  assert.equal(exemptDigest.neglected.length, 0);
  assert.equal(exemptDigest.atRisk.length, 1);

  const src = readFileSync(join(ROOT, "scripts", "battr-audit.mjs"), "utf8");
  assert.match(src, /dncToPond: true/, "DNC leads are marked for the Missed Opportunities pond");
  assert.match(src, /pondForSweep\(/, "sweeps use the DNC-aware router");
  assert.match(src, /## DNC — swept to \$\{rules\.dncSweepPond\}, tags kept/, "and the report lists them as going to that pond");
  assert.match(src, /!l\.dncExempt &&/, "the exemption skip stays in the sweep filter for when the flag is off");
  assert.match(src, /if \(lead\.dncExempt\) \{/, "and the sweep loop still holds exempt leads if the flag is off");
  assert.match(src, /dncSweepNote/, "DNC sweeps leave a do-not-call note");
  assert.match(rules.dncSweepNote({ pondName: "Missed Opportunities", previousOwner: "A", daysSinceTouch: 40, atRiskSince: "2026-11-25" }), /do not call/);
  const doc = readFileSync(join(ROOT, "docs", "battr-rules.md"), "utf8");
  assert.match(doc, /DNC sweeps/);
  assert.match(doc, /Missed Opportunities/);
  assert.match(doc, /dncSweepsToPond/);
});

check("warning grace: at least 3 days between the warning and the sweep (2 for Hot Leads)", () => {
  const audit = new Date("2026-12-01T20:00:00Z"); // AUDIT_DAY for the run that audits Tue 1 Dec
  assert.equal(daysSinceWarned("2026-11-28", audit), 3);
  assert.equal(daysSinceWarned("2026-11-30T00:00:00Z", audit), 1);
  assert.equal(daysSinceWarned(null, audit), null);
  assert.equal(graceDaysFor({ source_list_ids: [1106] }, rules), 3);
  assert.equal(graceDaysFor({ source_list_ids: [1144] }, rules), 2);
  assert.equal(warningGraceHold({ source_list_ids: [1106] }, "2026-11-28", rules, audit), null, "3 days: may sweep");
  assert.match(warningGraceHold({ source_list_ids: [1106] }, "2026-11-30", rules, audit), /warned 1 day ago/);
  assert.equal(warningGraceHold({ source_list_ids: [1144] }, "2026-11-29", rules, audit), null, "Hot Leads: 2 days");
  assert.equal(warningGraceHold({ source_list_ids: [1106] }, "2026-11-30", { ...rules, minDaysWarnedBeforeSweep: 0, minDaysWarnedBeforeSweepByList: {} }, audit), null, "switchable");
  const src = readFileSync(join(ROOT, "scripts", "battr-audit.mjs"), "utf8");
  assert.match(src, /!warningGraceHold\(l, stampOf\(l\), rules, AUDIT_DAY\)/, "grace-held leads are not counted as sweepable");
  assert.match(src, /const graceHold = warningGraceHold\(lead, stampOf\(lead\), rules, AUDIT_DAY\);/);
});

check("earliest sweep date: warning plus grace, not before the start date, Tue–Fri only", () => {
  const start = "2026-12-01";
  const ordinary = { source_list_ids: [1106] };
  const hot = { source_list_ids: [1144] };
  // A lead warned 28 Nov (3-day grace) is genuinely eligible on the launch night.
  assert.equal(earliestSweepDate(ordinary, "2026-11-28", rules, { auditDay: "2026-11-30", sweepsStartOn: start }), "2026-12-01");
  // Warned the night before 1 Dec: grace runs to 2 Dec (Wednesday), not the launch date.
  assert.equal(earliestSweepDate(ordinary, "2026-11-29", rules, { auditDay: "2026-11-30", sweepsStartOn: start }), "2026-12-02");
  // Hot Leads only need 2 days, so a 29 Nov warning is eligible on 1 Dec.
  assert.equal(earliestSweepDate(hot, "2026-11-29", rules, { auditDay: "2026-11-29", sweepsStartOn: start }), "2026-12-01");
  // After launch, a freshly warned lead is named on its own night, never 1 Dec.
  assert.equal(earliestSweepDate(ordinary, "2026-12-08", rules, { auditDay: "2026-12-09", sweepsStartOn: start }), "2026-12-11");
  // Eligible falling on Monday rolls forward to Tuesday.
  assert.equal(addCalendarDays("2026-12-04", 3), "2026-12-07"); // Monday
  assert.equal(nextAllowedSweepDay("2026-12-07", rules), "2026-12-08");
  assert.equal(earliestSweepDate(ordinary, "2026-12-04", rules, { auditDay: "2026-12-04", sweepsStartOn: start }), "2026-12-08");
  // Already eligible in the past: name the next upcoming sweep day, not 1 Dec.
  assert.equal(earliestSweepDate(ordinary, "2026-11-28", rules, { auditDay: "2026-12-10", sweepsStartOn: start }), "2026-12-10");
  // Paused: no date is named.
  assert.equal(earliestSweepDate(ordinary, "2026-11-28", rules, { auditDay: "2026-11-30", sweepsStartOn: "2027-01-01" }), null);
});

check("the way-overdue email names the lead's actual first sweep night, not the December 1 launch date", () => {
  const overdue = (over) => ({
    id: over.id ?? 1,
    name: over.name ?? "X Lead",
    owner: "A",
    ownerId: 1,
    status: "neglected",
    daysSinceTouch: 20,
    source_list_ids: over.source_list_ids ?? [1106],
    contact: { owner_group_ids: [], custom_fields: { fub: { customBattrAtRiskSince: over.stamp } } },
  });
  const digestOf = (lead, auditDay) =>
    buildAgentDigests([lead], { sweepsStartOn: "2026-12-01", auditDay, rules })[0];

  // True date after Dec 1: warned 29 Nov, 3-day grace → Wed, Dec 2.
  const later = digestOf(overdue({ stamp: "2026-11-29", name: "Later Lead" }), "2026-11-30");
  assert.equal(later.neglected[0].sweepOn, "2026-12-02");
  const laterText = renderDigestText(later);
  const laterHtml = renderDigestHtml(later);
  assert.match(laterText, /WAY OVERDUE \(1\)[\s\S]*on the night of Wed, Dec 2/);
  assert.match(laterHtml, /Way overdue \(1\)[\s\S]*on the night of Wed, Dec 2/);
  assert.doesNotMatch(laterText, /\bDec 1\b/);
  assert.doesNotMatch(laterHtml, /\bDec 1\b/);
  assert.doesNotMatch(laterText, /swept|sweeping/i, "no internal jargon in what an agent reads");

  // True date genuinely falls on Dec 1: warned 28 Nov, 3-day grace.
  const onLaunch = digestOf(overdue({ stamp: "2026-11-28", name: "Launch Lead" }), "2026-11-30");
  assert.equal(onLaunch.neglected[0].sweepOn, "2026-12-01");
  assert.match(renderDigestText(onLaunch), /on the night of Tue, Dec 1/);
  assert.match(renderDigestHtml(onLaunch), /on the night of Tue, Dec 1/);

  // Live sweep (audit day after the launch): a lead warned 8 Dec moves 11 Dec, not 1 Dec.
  const live = digestOf(overdue({ stamp: "2026-12-08", name: "Live Lead" }), "2026-12-09");
  assert.equal(live.neglected[0].sweepOn, "2026-12-11");
  const liveText = renderDigestText(live);
  assert.match(liveText, /on the night of Fri, Dec 11/);
  assert.doesNotMatch(liveText, /\bDec 1\b/);
  assert.doesNotMatch(liveText, /Heads up/, "no launch heads-up once sweeping is running");

  // Two leads, two nights: the date sits on each line, not a single Dec 1 sentence.
  const mixed = buildAgentDigests(
    [overdue({ id: 1, name: "Launch Lead", stamp: "2026-11-28" }), overdue({ id: 2, name: "Later Lead", stamp: "2026-11-29" })],
    { sweepsStartOn: "2026-12-01", auditDay: "2026-11-30", rules }
  )[0];
  const mixedText = renderDigestText(mixed);
  const mixedHtml = renderDigestHtml(mixed);
  assert.match(mixedText, /on the night shown next to each lead/);
  assert.match(mixedText, /Launch Lead — no contact in 20 days — moves the night of Tue, Dec 1/);
  assert.match(mixedText, /Later Lead — no contact in 20 days — moves the night of Wed, Dec 2/);
  assert.match(mixedHtml, /moves the night of Tue, Dec 1/);
  assert.match(mixedHtml, /moves the night of Wed, Dec 2/);
});

check("the launch heads-up stays until sweeping starts, and the audit names each lead's own night", () => {
  const quiet = { agent: "A", agentId: 1, atRisk: [{ id: 1, name: "A Lead", daysSinceTouch: 40 }], neglected: [], swept: [], unanswered: [], sweepsStartOn: "2026-12-01" };
  assert.match(renderDigestText({ ...quiet, auditDay: "2026-11-30" }), /Heads up: starting the night of Tue, Dec 1/);
  assert.doesNotMatch(renderDigestText({ ...quiet, auditDay: "2026-12-01" }), /Heads up/, "no heads-up on the first sweep night");
  const src = readFileSync(join(ROOT, "scripts", "battr-audit.mjs"), "utf8");
  assert.match(src, /sweepsStartOn: rules\.sweepsStartOn,/, "the start date is passed even after sweeping begins");
  assert.match(src, /auditDay: today,/);
  assert.match(src, /customBattrAtRiskSince = today/, "a lead flagged tonight has its stamp in memory for the email date");
  const doc = readFileSync(join(ROOT, "docs", "battr-rules.md"), "utf8");
  assert.match(doc, /actual first sweep night/);
});

check("SOI sweep priority (Mike, 30 Nov 2026): SOI-owned leads go first only through the until date, then most overdue first; caps still bind", () => {
  assert.deepEqual(rules.soiAgents, [
    "Angel Angelov",
    "Nicole Miller",
    "Kate Frihse",
    "Liza Rivera",
    "Lynda Hwang",
    "Susette Hein",
    "Karen Lakes",
    "Jamie Zahorobsky",
    "Tamika Rutledge",
    "Tamyra Roberts",
  ]);
  assert.equal(rules.prioritizeSoiSweepsUntil, "2026-12-04", "four opening sweep nights, then it turns itself off");
  assert.equal(isSoiAgent("Nicole Miller", rules), true);
  assert.equal(isSoiAgent("nicole miller", rules), true, "case-insensitive");
  assert.equal(isSoiAgent("Patty Cierley", rules), false, "Team Agents are ordinary priority");
  assert.equal(isSoiAgent("Adin Roland", rules), false, "unlisted accounts are ordinary priority");
  assert.equal(prioritizeSoiSweepsOn(rules, "2026-12-01"), true, "first sweep night is inside the window");
  assert.equal(prioritizeSoiSweepsOn(rules, "2026-12-04"), true, "the until date is inclusive");
  assert.equal(prioritizeSoiSweepsOn(rules, "2026-12-05"), false, "the next audit day reverts to most overdue first");
  assert.equal(prioritizeSoiSweepsOn({ ...rules, prioritizeSoiSweepsUntil: null }, "2026-12-01"), false, "null turns it off immediately");
  assert.equal(prioritizeSoiSweepsOn(rules, new Date("2026-12-05T07:59:59Z")), true, "still 4 Dec in Pacific time");
  assert.equal(prioritizeSoiSweepsOn(rules, new Date("2026-12-05T08:00:00Z")), false, "5 Dec 00:00 PT is outside the window");

  const lead = (id, owner, days) => ({ id, owner, daysSinceTouch: days, name: `L${id}`, stage: "Nurture", source: "Zillow" });
  const optsFor = (day) => {
    const soiFirst = prioritizeSoiSweepsOn(rules, day);
    return {
      perAgent: rules.maxSweepsPerAgentPerNight,
      total: rules.maxSweepsPerNight,
      batch: Math.min(rules.maxSweepsPerNight, rules.maxSweepsPerRun),
      ceiling: rules.maxSweepBacklog ?? Infinity,
      batchVerb: "swept",
      rank: (l) => l.daysSinceTouch,
      priority: soiFirst ? (l) => (isSoiAgent(l.owner, rules) ? 1 : 0) : () => 0,
      orderNote: soiFirst ? "SOI agents first, then most overdue" : "most overdue first",
    };
  };

  // A less-overdue SOI lead still goes before a more-overdue Team lead during the window.
  const mixed = [
    lead(1, "Patty Cierley", 200),
    lead(2, "Nicole Miller", 40),
    lead(3, "Eric Graham", 180),
    lead(4, "Lynda Hwang", 35),
    lead(5, "Nik Sharapov", 150),
  ];
  const firstNight = planCaps(mixed, optsFor("2026-12-01"));
  assert.deepEqual(firstNight.send.map((l) => l.id), [2, 4, 1, 3, 5], "SOI first even when less overdue, then most overdue");
  assert.equal(firstNight.send.filter((l) => isSoiAgent(l.owner, rules)).length, 2);

  // After the window: the 200-day Team lead outranks the 40-day SOI lead.
  const after = planCaps(mixed, optsFor("2026-12-05"));
  assert.deepEqual(after.send.map((l) => l.id), [1, 3, 5, 2, 4], "most overdue first across everyone once the date passes");

  // Caps still bind during the window: one SOI agent cannot exceed 10, and the nightly 30 still holds.
  const oneSoi = Array.from({ length: 15 }, (_, i) => lead(100 + i, "Nicole Miller", 20 + i));
  const patty = Array.from({ length: 15 }, (_, i) => lead(200 + i, "Patty Cierley", 100 + i));
  const eric = Array.from({ length: 15 }, (_, i) => lead(300 + i, "Eric Graham", 80 + i));
  const kenny = Array.from({ length: 15 }, (_, i) => lead(400 + i, "Kenny Chung", 60 + i));
  const capped = planCaps([...oneSoi, ...patty, ...eric, ...kenny], optsFor("2026-12-04"));
  assert.equal(capped.send.length, 30, "per-run / nightly batch cap of 30");
  assert.equal(capped.send.filter((l) => l.owner === "Nicole Miller").length, 10, "per-agent cap of 10 still binds for SOI");
  assert.equal(capped.send.filter((l) => l.owner === "Patty Cierley").length, 10, "per-agent cap of 10 still binds for Team Agents");
  assert.equal(capped.send.filter((l) => l.owner === "Eric Graham").length, 10);
  assert.equal(capped.send.filter((l) => l.owner === "Kenny Chung").length, 0, "Kenny is less overdue than Patty and Eric, so he waits");
  assert.ok(capped.held.some((h) => /per-agent limit/.test(h.holdReason)));
  assert.ok(capped.held.some((h) => /SOI agents first, then most overdue/.test(h.holdReason)));

  // Nudges do not take the SOI priority: the audit only passes it on the sweep plan.
  const src = readFileSync(join(ROOT, "scripts", "battr-audit.mjs"), "utf8");
  assert.match(src, /priority: soiFirst \? \(l\) => \(isSoiAgent\(l\.owner, rules\) \? 1 : 0\) : \(\) => 0/, "sweeps use the SOI priority while the window is on");
  assert.doesNotMatch(src, /planCaps\(nudgeQueue, \{[^}]*priority/, "nudges are not reordered by SOI");
  const doc = readFileSync(join(ROOT, "docs", "battr-rules.md"), "utf8");
  assert.match(doc, /prioritizeSoiSweepsUntil/);
  assert.match(doc, /After 4 Dec the order reverts/);

  // The nightly report names the window and how many of the batch are SOI-owned.
  const base = { results: [], dry: true, profile: "battr", rules, auditDay: new Date("2026-12-01T20:00:00Z") };
  const plan = {
    send: [lead(2, "Nicole Miller", 40), lead(1, "Patty Cierley", 200)],
    held: [lead(3, "Eric Graham", 180)],
    sendIds: new Set([2, 1]),
    tripped: false,
    total: 3,
    nightsToClear: 2,
    batch: 30,
    onHold: true,
    soiFirst: true,
  };
  const preview = renderParitySections({ ...base, actions: { swept: [], nudgePlan: { send: [], held: [], tripped: false, total: 0 }, sweepPlan: plan } }).join("\n");
  assert.match(preview, /Sweep preview for the first sweep night/);
  assert.match(preview, /SOI agents first through 2026-12-04/);
  assert.match(preview, /1 of the 2 in tonight's batch are SOI-owned/);
  const reverted = renderParitySections({
    ...base,
    auditDay: new Date("2026-12-05T20:00:00Z"),
    actions: { swept: [], nudgePlan: { send: [], held: [], tripped: false, total: 0 }, sweepPlan: { ...plan, soiFirst: false, onHold: false } },
  }).join("\n");
  assert.doesNotMatch(reverted, /SOI agents first/);
  assert.match(reverted, /most overdue first/);
});
