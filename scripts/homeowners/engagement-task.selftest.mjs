#!/usr/bin/env node
/**
 * Hot-engagement Follow Up Boss task. No network, no database, no email.
 *
 *   npm run engagement:test
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  engagementCooldownDays,
  engagementTaskFallbackUserId,
  engagementTaskMinScore,
  engagementTaskName,
  engagementTasksEnabled,
  maybeCreateEngagementTask,
  scoreWithCurrentView,
} from "../../src/lib/homeowners/engagementTask.ts";
import { engagementClaimAllowed, pacificDay } from "../../src/lib/homeowners/store.ts";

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
  const calls = { claim: 0, release: 0, resolve: 0, create: 0, tasks: [] };
  const claims = new Map();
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
    const src = readFileSync(new URL("../../src/app/api/dashboard/view/route.ts", import.meta.url), "utf8");
    assert.match(src, /const priorViews = \[\.\.\.\(homeowner\?\.views \?\? \[\]\)\]/);
    assert.match(src, /maybeCreateEngagementTask\(\{ \.\.\.homeowner, views: priorViews \}\)/);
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
