#!/usr/bin/env node
/**
 * Update Home Details task rotation. No network, no database.
 *
 *   npm run details-task:test
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  detailsTaskName,
  isDetailsTaskName,
  maybeCreateDetailsTask,
} from "../../src/lib/homeowners/detailsTask.ts";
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

await test("details rotation is independent of the task and alert rings", async () => {
  const store = homeownerStore();
  assert.equal(await store.nextEngagementPondUser([118, 116]), 118);
  assert.equal(await store.nextAlertPondUser([118, 116]), 118);
  assert.equal(await store.nextDetailsPondUser([118, 116]), 118);
  assert.equal(await store.nextEngagementPondUser([118, 116]), 116);
  assert.equal(await store.nextDetailsPondUser([118, 116]), 116);
});

function harness(extra = {}) {
  const created = [];
  const reassigned = [];
  let seq = 0;
  const ids = [118, 116];
  const env = {
    FUB_API_KEY: "test-key",
    ENGAGEMENT_TASK_POND_USER_IDS: "118,116",
    ...(extra.env ?? {}),
  };
  const deps = {
    env,
    now: new Date("2026-12-08T18:00:00Z"),
    async findPersonId() {
      return extra.personId === undefined ? 35155 : extra.personId;
    },
    async findOpenTask() {
      return extra.open === undefined ? null : extra.open;
    },
    async nextUser(ring) {
      assert.deepEqual(ring, ids);
      const id = ids[seq % ids.length];
      seq++;
      return id;
    },
    async createTask(task) {
      created.push(task);
      return true;
    },
    async reassignTask(taskId, userId) {
      reassigned.push({ taskId, userId });
      return true;
    },
  };
  return {
    created,
    reassigned,
    run(tags, more = {}) {
      return maybeCreateDetailsTask(
        {
          email: "ryan@example.com",
          phone: "7025550100",
          address: "1281 Corista Dr, Henderson, NV 89052",
          tags,
          ...more,
        },
        deps,
      );
    },
  };
}

await test("every Update Home Facts lead rotates, even when an agent is already assigned", async () => {
  const h = harness();
  const first = await h.run(["Homeowner Dashboard", "Update Home Facts"]);
  const second = await h.run(["Update Home Facts"]);
  assert.equal(first.created, true);
  assert.equal(second.created, true);
  assert.equal(h.created[0].assignedUserId, 118);
  assert.equal(h.created[1].assignedUserId, 116);
  assert.equal(h.created[0].personId, 35155);
  assert.equal(h.created[0].name.startsWith("Lead Wants to Update Home Details"), true);
  assert.match(h.created[0].name, /1281 Corista Dr/);
  assert.equal(h.reassigned.length, 0);
});

await test("other lead tags do not create a details task", async () => {
  const h = harness();
  const result = await h.run(["Requested CMA", "List With Us"]);
  assert.equal(result.reason, "not-details");
  assert.equal(h.created.length, 0);
});

await test("a missing person does not rotate or create a task", async () => {
  const h = harness({ personId: null });
  const result = await h.run(["Update Home Facts"]);
  assert.equal(result.reason, "no-person");
  assert.equal(h.created.length, 0);
});

await test("an existing task assigned outside the ring is moved onto the rotation", async () => {
  const h = harness({ open: { id: 9, assignedUserId: 42 } });
  const result = await h.run(["Update Home Facts"]);
  assert.equal(result.reassigned, true);
  assert.deepEqual(h.reassigned, [{ taskId: 9, userId: 118 }]);
  assert.equal(h.created.length, 0);
});

await test("an open task already on Resty or Karen is left alone", async () => {
  const h = harness({ open: { id: 9, assignedUserId: 116 } });
  const result = await h.run(["Update Home Facts"]);
  assert.equal(result.reason, "already-on-rotation");
  assert.equal(h.reassigned.length, 0);
  assert.equal(h.created.length, 0);
});

await test("task name matches the item Mike sees and stays within Follow Up Boss's limit", () => {
  assert.equal(isDetailsTaskName("Lead Wants to Update Home Details"), true);
  assert.equal(isDetailsTaskName("Lead Wants to Update Home Details: 1 Main St"), true);
  assert.equal(isDetailsTaskName("Something else"), false);
  const long = detailsTaskName("x".repeat(300));
  assert.ok(long.length <= 240);
  assert.ok(long.startsWith("Lead Wants to Update Home Details"));
});

await test("the lead route asks for the details task after the CRM event", () => {
  const src = readFileSync(new URL("../../src/app/api/lead/route.ts", import.meta.url), "utf8");
  const eventAt = src.indexOf("v1/events");
  const taskAt = src.indexOf("await maybeCreateDetailsTask");
  assert.ok(eventAt > 0 && taskAt > eventAt);
  const call = src.slice(taskAt - 40, taskAt + 80);
  assert.match(call, /try/);
});

console.log(`\n${passed} passed`);
