#!/usr/bin/env node
/**
 * Hot-engagement Follow Up Boss task. No network, no database, no email.
 *
 *   npm run engagement:test
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  agentAlertsEnabled,
  engagementAlertDelivery,
  notifyEngagementAssignee,
} from "../../src/lib/homeowners/agentAlert.ts";
import {
  engagementAssigneeSource,
  engagementCooldownDays,
  engagementTaskFallbackUserId,
  engagementTaskMinScore,
  engagementTaskName,
  engagementTaskPondUserIds,
  engagementTasksEnabled,
  fubPeopleSearchParams,
  maybeCreateEngagementTask,
  parseFubPerson,
  scoreWithCurrentView,
} from "../../src/lib/homeowners/engagementTask.ts";
import { engagementClaimAllowed, pacificDay, pondUserAt } from "../../src/lib/homeowners/store.ts";

const DAY = 86_400_000;
let passed = 0;

function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed++;
      console.log(`ok  ${name}`);
    });
}

const hoursAgo = (h) => new Date(Date.now() - h * 3_600_000).toISOString();

function homeowner(overrides = {}) {
  const now = new Date().toISOString();
  return {
    id: "h1",
    token: "tok-ryan",
    firstName: "Ryan",
    lastName: "Hamilton",
    email: "ryan@example.com",
    phone: "7022863092",
    address: "1281 Corista Dr",
    city: "Henderson",
    state: "NV",
    zip: "89052",
    subscribed: true,
    source: "fub",
    fubPersonId: "999",
    createdAt: now,
    updatedAt: now,
    estimates: [],
    views: [],
    ...overrides,
  };
}

/** One recent view already on file. Plus the view being handled, the score is Hot. */
function hot(overrides = {}) {
  return homeowner({ views: [hoursAgo(2), hoursAgo(5), hoursAgo(20), hoursAgo(30), hoursAgo(40)], ...overrides });
}

function harness(overrides = {}) {
  const calls = {
    claim: 0,
    release: 0,
    resolve: 0,
    create: 0,
    pond: 0,
    tasks: [],
    recorded: [],
    notified: [],
  };
  const claims = new Map();
  let pondSeq = 0;
  const env = {
    ENGAGEMENT_TASK_ENABLED: "true",
    FUB_API_KEY: "test-key",
    ...(overrides.env ?? {}),
  };
  const person = overrides.person === undefined ? { id: 42, assignedUserId: 7 } : overrides.person;
  const deps = {
    env,
    now: overrides.now ?? new Date(),
    async claim(token, days) {
      calls.claim++;
      const last = claims.has(token) ? claims.get(token) : null;
      if (!engagementClaimAllowed(last, Date.now(), days)) return false;
      claims.set(token, Date.now());
      return true;
    },
    async release(token) {
      calls.release++;
      claims.delete(token);
    },
    async resolvePerson() {
      calls.resolve++;
      if (overrides.resolveThrows) throw new Error("network");
      return person;
    },
    async createTask(task) {
      calls.create++;
      calls.tasks.push(task);
      if (overrides.createThrows) throw new Error("network");
      if (overrides.createOk === false) return { ok: false, reason: "fub_500" };
      return { ok: true };
    },
    async nextPondUser(userIds) {
      calls.pond++;
      const id = userIds[pondSeq % userIds.length];
      pondSeq += 1;
      return id;
    },
    async recordAssignee(token, userId) {
      calls.recorded.push({ token, userId });
    },
    async notifyAssignee(_homeowner, info) {
      calls.notified.push(info);
      if (overrides.notifyThrows) throw new Error("email");
    },
  };
  return { calls, claims, deps };
}

const tests = [
  test("flag defaults off, including lookalike values", () => {
    assert.equal(engagementTasksEnabled({}), false);
    assert.equal(engagementTasksEnabled({ ENGAGEMENT_TASK_ENABLED: "TRUE" }), false);
    assert.equal(engagementTasksEnabled({ ENGAGEMENT_TASK_ENABLED: "1" }), false);
    assert.equal(engagementTasksEnabled({ ENGAGEMENT_TASK_ENABLED: " true " }), true);
    assert.equal(engagementCooldownDays({}), 14);
    assert.equal(engagementCooldownDays({ ENGAGEMENT_TASK_COOLDOWN_DAYS: "0" }), 14);
    assert.equal(engagementCooldownDays({ ENGAGEMENT_TASK_COOLDOWN_DAYS: "7" }), 7);
    assert.equal(engagementCooldownDays({ ENGAGEMENT_TASK_COOLDOWN_DAYS: "400" }), 90);
    assert.equal(engagementTaskMinScore({}), 60);
    assert.equal(engagementTaskMinScore({ ENGAGEMENT_TASK_MIN_SCORE: "nope" }), 60);
    assert.equal(engagementTaskMinScore({ ENGAGEMENT_TASK_MIN_SCORE: "80" }), 80);
    assert.equal(engagementTaskFallbackUserId({}), null);
    assert.equal(engagementTaskFallbackUserId({ ENGAGEMENT_TASK_FALLBACK_USER_ID: "15" }), 15);
    assert.equal(engagementTaskFallbackUserId({ ENGAGEMENT_TASK_FALLBACK_USER_ID: "0" }), null);
  }),

  test("score counts this view and matches the Hot cutoff", () => {
    assert.equal(scoreWithCurrentView([]), 34);
    assert.equal(scoreWithCurrentView([hoursAgo(1)]), 68);
    assert.equal(scoreWithCurrentView([hoursAgo(1), hoursAgo(2), hoursAgo(3), hoursAgo(4), hoursAgo(5)]), 100);
  }),

  test("claim window is closed until the cooldown elapses", () => {
    const now = Date.now();
    assert.equal(engagementClaimAllowed(null, now, 14), true);
    assert.equal(engagementClaimAllowed(now - 13 * DAY, now, 14), false);
    assert.equal(engagementClaimAllowed(now - 14 * DAY, now, 14), true);
  }),

  test("disabled flag does not claim or call Follow Up Boss", async () => {
    const h = harness({ env: { ENGAGEMENT_TASK_ENABLED: "" } });
    const result = await maybeCreateEngagementTask(hot(), h.deps);
    assert.deepEqual(result, { created: false, reason: "disabled" });
    assert.equal(h.calls.claim, 0);
    assert.equal(h.calls.resolve, 0);
    assert.equal(h.calls.create, 0);
  }),

  test("a single view stays under Hot and creates nothing", async () => {
    const h = harness();
    const result = await maybeCreateEngagementTask(homeowner({ views: [] }), h.deps);
    assert.deepEqual(result, { created: false, reason: "below_threshold" });
    assert.equal(h.calls.claim, 0);
    assert.equal(h.calls.create, 0);
  }),

  test("Hot score creates one task for the assigned agent", async () => {
    const h = harness();
    const who = hot();
    const result = await maybeCreateEngagementTask(who, h.deps);
    assert.deepEqual(result, { created: true });
    assert.equal(h.calls.create, 1);
    const task = h.calls.tasks[0];
    assert.equal(task.personId, 42);
    assert.equal(task.assignedUserId, 7);
    assert.equal(task.type, "Follow Up");
    assert.equal(task.dueDate, pacificDay(h.deps.now));
    assert.match(task.name, /Ryan Hamilton/);
    assert.match(task.name, /score 100/);
    assert.match(task.name, /1281 Corista Dr, Henderson/);
    assert.equal(h.calls.notified.length, 0);
    assert.equal(h.calls.pond, 0);
    assert.deepEqual(h.calls.recorded, [{ token: "tok-ryan", userId: 7 }]);
  }),

  test("a second view inside the cooldown does not create another task", async () => {
    const h = harness();
    const first = await maybeCreateEngagementTask(hot(), h.deps);
    const second = await maybeCreateEngagementTask(hot(), h.deps);
    assert.deepEqual(first, { created: true });
    assert.deepEqual(second, { created: false, reason: "deduped" });
    assert.equal(h.calls.create, 1);
    assert.equal(h.calls.resolve, 1);
  }),

  test("after the cooldown a new task is allowed", async () => {
    const h = harness({ env: { ENGAGEMENT_TASK_COOLDOWN_DAYS: "14" } });
    await maybeCreateEngagementTask(hot(), h.deps);
    h.claims.set("tok-ryan", Date.now() - 14 * DAY);
    const again = await maybeCreateEngagementTask(hot(), h.deps);
    assert.deepEqual(again, { created: true });
    assert.equal(h.calls.create, 2);
  }),

  test("Follow Up Boss failure releases the claim so the next view retries", async () => {
    const h = harness({ createOk: false });
    const failed = await maybeCreateEngagementTask(hot(), h.deps);
    assert.deepEqual(failed, { created: false, reason: "fub_error" });
    assert.equal(h.calls.release, 1);
    assert.equal(h.claims.size, 0);
    h.deps.createTask = async (task) => {
      h.calls.create++;
      h.calls.tasks.push(task);
      return { ok: true };
    };
    const retried = await maybeCreateEngagementTask(hot(), h.deps);
    assert.deepEqual(retried, { created: true });
  }),

  test("a thrown Follow Up Boss error is swallowed and the claim is released", async () => {
    const h = harness({ createThrows: true });
    const result = await maybeCreateEngagementTask(hot(), h.deps);
    assert.deepEqual(result, { created: false, reason: "fub_error" });
    assert.equal(h.calls.release, 1);
    assert.equal(h.claims.size, 0);
  }),

  test("no assigned agent uses the fallback user id", async () => {
    const h = harness({
      person: { id: 42 },
      env: { ENGAGEMENT_TASK_FALLBACK_USER_ID: "15" },
    });
    const result = await maybeCreateEngagementTask(hot(), h.deps);
    assert.deepEqual(result, { created: true });
    assert.equal(h.calls.tasks[0].assignedUserId, 15);
  }),

  test("no assignee and no fallback skips without holding the claim", async () => {
    const h = harness({ person: { id: 42 } });
    const result = await maybeCreateEngagementTask(hot(), h.deps);
    assert.deepEqual(result, { created: false, reason: "no_assignee" });
    assert.equal(h.calls.create, 0);
    assert.equal(h.calls.release, 1);
    assert.equal(h.claims.size, 0);
  }),

  test("unknown person releases the claim", async () => {
    const h = harness({ person: null });
    const result = await maybeCreateEngagementTask(hot(), h.deps);
    assert.deepEqual(result, { created: false, reason: "no_person" });
    assert.equal(h.calls.release, 1);
    assert.equal(h.claims.size, 0);
  }),

  test("missing email and person id never claims", async () => {
    const h = harness();
    const result = await maybeCreateEngagementTask(
      hot({ email: "", fubPersonId: undefined }),
      h.deps,
    );
    assert.deepEqual(result, { created: false, reason: "missing_contact" });
    assert.equal(h.calls.claim, 0);
  }),

  test("missing Follow Up Boss key never claims", async () => {
    const h = harness({ env: { FUB_API_KEY: "" } });
    const result = await maybeCreateEngagementTask(hot(), h.deps);
    assert.deepEqual(result, { created: false, reason: "fub_not_configured" });
    assert.equal(h.calls.claim, 0);
  }),

  test("a higher min score holds the task until the score reaches it", async () => {
    const h = harness({ env: { ENGAGEMENT_TASK_MIN_SCORE: "90" } });
    const warm = await maybeCreateEngagementTask(homeowner({ views: [hoursAgo(1)] }), h.deps);
    assert.deepEqual(warm, { created: false, reason: "below_threshold" });
    const hotter = await maybeCreateEngagementTask(hot(), h.deps);
    assert.deepEqual(hotter, { created: true });
  }),

  test("task name stays inside Follow Up Boss's length limit", () => {
    const name = engagementTaskName(
      { firstName: "Ryan", lastName: "Hamilton", address: "A".repeat(300), city: "Henderson" },
      100,
    );
    assert.ok(name.length <= 240);
    assert.match(name, /Ryan Hamilton/);
  }),

  test("the dashboard view route scores the pre-record views and asks for a task", () => {
    const route = readFileSync(new URL("../../src/app/api/dashboard/view/route.ts", import.meta.url), "utf8");
    const src = readFileSync(new URL("../../src/lib/homeowners/dashboardView.ts", import.meta.url), "utf8");
    assert.match(route, /handleDashboardView/);
    assert.match(src, /const priorViews = \[\.\.\.\(homeowner\?\.views \?\? \[\]\)\]/);
    assert.match(src, /maybeCreateEngagementTask\(\{ \.\.\.homeowner, views: priorViews \}\)/);
    assert.doesNotMatch(src, /notifyAssignedAgent/);
    assert.match(src, /sendHomeownerActivity\("repeat-viewer", homeowner\)/);
  }),

  test("pond membership is assignedPondId, and the list search includes pond leads", () => {
    const pond = parseFubPerson({ id: 5, assignedUserId: 7, assignedPondId: 3 });
    assert.equal(pond?.inPond, true);
    assert.equal(pond?.assignedUserId, 7);
    assert.equal(parseFubPerson({ id: 5, assignedUserId: 7 })?.inPond, false);
    assert.equal(parseFubPerson({ id: 5 })?.assignedUserId, undefined);
    assert.equal(parseFubPerson({ id: 5, assignedPondId: 0 })?.inPond, false);
    assert.equal(parseFubPerson(null), null);
    const q = fubPeopleSearchParams("a@b.com");
    assert.equal(q.get("includePonds"), "1");
    assert.match(q.get("fields") ?? "", /assignedPondId/);
    assert.equal(q.get("email"), "a@b.com");
  }),

  test("rotation index walks the env order and wraps", () => {
    // 118 then 116 is the operator's rotation, passed in as env data.
    assert.deepEqual(engagementTaskPondUserIds({ ENGAGEMENT_TASK_POND_USER_IDS: "118, 116" }), [118, 116]);
    assert.deepEqual(engagementTaskPondUserIds({ ENGAGEMENT_TASK_POND_USER_IDS: "118,nope,0,116" }), [118, 116]);
    assert.deepEqual(engagementTaskPondUserIds({}), []);
    assert.equal(pondUserAt([118, 116], 0), 118);
    assert.equal(pondUserAt([118, 116], 1), 116);
    assert.equal(pondUserAt([118, 116], 2), 118);
    assert.equal(pondUserAt([], 0), null);
    assert.equal(
      engagementAssigneeSource({ inPond: true, assignedUserId: 7 }, { ENGAGEMENT_TASK_POND_USER_IDS: "118,116" }),
      "rotate",
    );
    assert.equal(
      engagementAssigneeSource({ assignedUserId: 7 }, { ENGAGEMENT_TASK_POND_USER_IDS: "118,116" }),
      "assigned",
    );
    assert.equal(engagementAssigneeSource({ inPond: true, assignedUserId: 7 }, {}), "none");
    assert.equal(engagementAssigneeSource({}, { ENGAGEMENT_TASK_FALLBACK_USER_ID: "15" }), "fallback");
  }),

  test("a pond lead alternates the rotation even when an agent id is set", async () => {
    const h = harness({
      person: { id: 42, assignedUserId: 7, inPond: true },
      env: { ENGAGEMENT_TASK_POND_USER_IDS: "118,116", AGENT_ALERTS_ENABLED: "true" },
    });
    const ids = [];
    for (const token of ["t1", "t2", "t3"]) {
      const result = await maybeCreateEngagementTask(hot({ token }), h.deps);
      assert.deepEqual(result, { created: true });
      ids.push(h.calls.tasks.at(-1).assignedUserId);
    }
    assert.deepEqual(ids, [118, 116, 118]);
    assert.deepEqual(
      h.calls.notified.map((n) => n.userId),
      [118, 116, 118],
    );
    assert.deepEqual(
      h.calls.recorded.map((r) => r.userId),
      [118, 116, 118],
    );
    assert.equal(h.calls.pond, 3);
  }),

  test("an unassigned lead uses the rotation, not the single fallback", async () => {
    const h = harness({
      person: { id: 42 },
      env: { ENGAGEMENT_TASK_POND_USER_IDS: "118,116", ENGAGEMENT_TASK_FALLBACK_USER_ID: "15" },
    });
    await maybeCreateEngagementTask(hot({ token: "u1" }), h.deps);
    await maybeCreateEngagementTask(hot({ token: "u2" }), h.deps);
    assert.deepEqual(
      h.calls.tasks.map((t) => t.assignedUserId),
      [118, 116],
    );
    assert.equal(h.calls.pond, 2);
  }),

  test("an assigned lead who is not in a pond stays with that agent", async () => {
    const h = harness({
      person: { id: 42, assignedUserId: 7, inPond: false },
      env: { ENGAGEMENT_TASK_POND_USER_IDS: "118,116", AGENT_ALERTS_ENABLED: "true" },
    });
    const result = await maybeCreateEngagementTask(hot(), h.deps);
    assert.deepEqual(result, { created: true });
    assert.equal(h.calls.tasks[0].assignedUserId, 7);
    assert.equal(h.calls.notified[0].userId, 7);
    assert.equal(h.calls.pond, 0);
  }),

  test("an empty rotation list falls back to ENGAGEMENT_TASK_FALLBACK_USER_ID", async () => {
    const h = harness({
      person: { id: 42, assignedUserId: 7, inPond: true },
      env: { ENGAGEMENT_TASK_POND_USER_IDS: " , nope ", ENGAGEMENT_TASK_FALLBACK_USER_ID: "15" },
    });
    const result = await maybeCreateEngagementTask(hot(), h.deps);
    assert.equal(result.created, true);
    assert.equal(h.calls.tasks[0].assignedUserId, 15);
    assert.equal(h.calls.pond, 0);
  }),

  test("a pond lead with no rotation list and no fallback is skipped", async () => {
    const h = harness({ person: { id: 42, assignedUserId: 7, inPond: true } });
    const result = await maybeCreateEngagementTask(hot(), h.deps);
    assert.deepEqual(result, { created: false, reason: "no_assignee" });
    assert.equal(h.calls.create, 0);
    assert.equal(h.calls.release, 1);
    assert.equal(h.calls.notified.length, 0);
  }),

  test("the cooldown covers the task and the email together", async () => {
    const h = harness({ env: { AGENT_ALERTS_ENABLED: "true" } });
    await maybeCreateEngagementTask(hot(), h.deps);
    await maybeCreateEngagementTask(hot(), h.deps);
    assert.equal(h.calls.create, 1);
    assert.equal(h.calls.notified.length, 1);
  }),

  test("a failed task does not email and releases the claim", async () => {
    const h = harness({ createOk: false, env: { AGENT_ALERTS_ENABLED: "true" } });
    const result = await maybeCreateEngagementTask(hot(), h.deps);
    assert.deepEqual(result, { created: false, reason: "fub_error" });
    assert.equal(h.calls.notified.length, 0);
    assert.equal(h.calls.release, 1);
    assert.equal(h.calls.recorded.length, 0);
  }),

  test("an email failure does not release the task claim", async () => {
    const h = harness({
      notifyThrows: true,
      env: { AGENT_ALERTS_ENABLED: "true" },
    });
    const result = await maybeCreateEngagementTask(hot(), h.deps);
    assert.deepEqual(result, { created: true });
    assert.equal(h.calls.release, 0);
    assert.equal(h.claims.size, 1);
    assert.equal(h.calls.notified.length, 1);
  }),

  test("the rotation counter is one atomic upsert and the assignee is stored on the claim", () => {
    const src = readFileSync(new URL("../../src/lib/homeowners/postgres.ts", import.meta.url), "utf8");
    assert.match(src, /CREATE TABLE IF NOT EXISTS homeowner_engagement_rotation/);
    assert.match(src, /ON CONFLICT \(id\) DO UPDATE/);
    assert.match(src, /SET seq = homeowner_engagement_rotation\.seq \+ 1/);
    assert.match(src, /RETURNING seq/);
    assert.match(src, /ADD COLUMN IF NOT EXISTS assigned_user_id/);
    assert.match(src, /pondUserAt\(userIds, seq - 1\)/);
  }),

  test("AGENT_ALERT_TO is a CC, or the recipient when the user has no email", () => {
    assert.equal(agentAlertsEnabled({}), false);
    assert.equal(agentAlertsEnabled({ AGENT_ALERTS_ENABLED: "true" }), true);
    assert.equal(agentAlertsEnabled({ AGENT_ALERTS_ENABLED: "TRUE" }), false);
    assert.deepEqual(engagementAlertDelivery("karen@example.com", "owner@example.com"), {
      to: "karen@example.com",
      cc: ["owner@example.com"],
    });
    assert.deepEqual(engagementAlertDelivery("", "a@example.com, b@example.com"), {
      to: "a@example.com",
      cc: ["b@example.com"],
    });
    assert.equal(engagementAlertDelivery("", ""), null);
    assert.deepEqual(engagementAlertDelivery("karen@example.com", "karen@example.com"), {
      to: "karen@example.com",
      cc: [],
    });
  }),

  test("engagement email goes to the task user and CCs AGENT_ALERT_TO", async () => {
    const sent = [];
    const result = await notifyEngagementAssignee(
      hot(),
      { userId: 118, personId: 42, score: 100 },
      {
        env: { AGENT_ALERTS_ENABLED: "true", AGENT_ALERT_TO: "owner@example.com", RESEND_API_KEY: "rk" },
        async lookupUser(id) {
          assert.equal(id, 118);
          return { email: "karen@example.com", name: "Karen V" };
        },
        async send(msg) {
          sent.push(msg);
          return { ok: true };
        },
      },
    );
    assert.deepEqual(result, { sent: true });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, "karen@example.com");
    assert.deepEqual(sent[0].cc, ["owner@example.com"]);
    assert.match(sent[0].subject, /Hot homeowner — score 100/);
    assert.match(sent[0].text, /Karen V/);
    assert.match(sent[0].text, /score \(100\)|score 100|Reached a hot engagement score \(100\)/);
  }),

  test("engagement email uses AGENT_ALERT_TO when the user has no email", async () => {
    const sent = [];
    const result = await notifyEngagementAssignee(
      hot(),
      { userId: 116, personId: 42, score: 80 },
      {
        env: { AGENT_ALERTS_ENABLED: "true", AGENT_ALERT_TO: "a@example.com, b@example.com" },
        async lookupUser() {
          return { email: "", name: "Resty" };
        },
        async send(msg) {
          sent.push(msg);
          return { ok: true };
        },
      },
    );
    assert.deepEqual(result, { sent: true });
    assert.equal(sent[0].to, "a@example.com");
    assert.deepEqual(sent[0].cc, ["b@example.com"]);
    assert.match(sent[0].text, /Resty/);
  }),

  test("engagement email stays off unless AGENT_ALERTS_ENABLED is exactly true", async () => {
    let lookups = 0;
    const result = await notifyEngagementAssignee(
      hot(),
      { userId: 116, personId: 1, score: 80 },
      {
        env: { AGENT_ALERTS_ENABLED: "TRUE", AGENT_ALERT_TO: "a@example.com", RESEND_API_KEY: "rk" },
        async lookupUser() {
          lookups++;
          return { email: "x@example.com", name: "X" };
        },
        async send() {
          throw new Error("should not send");
        },
      },
    );
    assert.deepEqual(result, { sent: false, reason: "disabled" });
    assert.equal(lookups, 0);
  }),

  test("engagement email with no address is skipped", async () => {
    const result = await notifyEngagementAssignee(
      hot(),
      { userId: 116, personId: 1, score: 80 },
      {
        env: { AGENT_ALERTS_ENABLED: "true", RESEND_API_KEY: "rk" },
        async lookupUser() {
          return { email: "", name: "" };
        },
        async send() {
          throw new Error("should not send");
        },
      },
    );
    assert.deepEqual(result, { sent: false, reason: "no_recipient" });
  }),

  test("engagement email without Resend does not throw", async () => {
    const result = await notifyEngagementAssignee(
      hot(),
      { userId: 1, personId: 2, score: 80 },
      {
        env: { AGENT_ALERTS_ENABLED: "true" },
        async lookupUser() {
          throw new Error("should not look up");
        },
      },
    );
    assert.deepEqual(result, { sent: false, reason: "resend_not_configured" });
  }),
];

const results = await Promise.allSettled(tests);
const failed = results.filter((r) => r.status === "rejected");
for (const f of failed) console.error(f.reason);
if (failed.length) {
  console.error(`\n${failed.length} failed, ${passed} passed`);
  process.exit(1);
}
console.log(`\n${passed} passed`);
