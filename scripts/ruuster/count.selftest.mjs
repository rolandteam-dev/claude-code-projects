#!/usr/bin/env node
/**
 * The buyer-count command. No network and no Follow Up Boss key.
 *
 *   npm run ruuster:count:test
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { liveCountAllowed, readPeople, runCount } from "./count-buyers.mjs";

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

const SECRET = "hidden-person@example.com";
const NAME = "Hidden Person";

test("the script source cannot write", () => {
  const src = readFileSync(new URL("./count-buyers.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(src, /\b(POST|PUT|PATCH|DELETE)\b/);
  assert.doesNotMatch(src, /fubExchange/);
  assert.match(src, /createFubReadClient/);
  const allow = src.indexOf("if (!liveCountAllowed");
  const client = src.lastIndexOf("createFubReadClient(");
  assert.ok(allow !== -1 && client !== -1 && allow < client);
  assert.equal(liveCountAllowed({}), false);
  assert.equal(liveCountAllowed({ RUUSTER_COUNT_ALLOW_LIVE: "TRUE" }), false);
  assert.equal(liveCountAllowed({ RUUSTER_COUNT_ALLOW_LIVE: "true" }), true);
});

test("a live read is refused until the flag is exactly true", async () => {
  const errors = [];
  const code = await runCount(["node", "count-buyers.mjs", "--live"], { RUUSTER_EXCLUSION_EMAILS: "other@example.com" }, {
    log: () => {
      throw new Error("a refused live read must not print a census");
    },
    error: (line) => errors.push(line),
  });
  assert.equal(code, 2);
  assert.match(errors.join("\n"), /RUUSTER_COUNT_ALLOW_LIVE/);
  assert.ok(!errors.join("\n").includes(SECRET));
});

test("a fixture count is counts only", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ruuster-count-"));
  const fixture = join(dir, "people.json");
  writeFileSync(
    fixture,
    JSON.stringify([
      {
        name: NAME,
        phone: "702-555-0100",
        address: "line-1",
        emails: [{ value: SECRET }],
        tags: ["Buyer"],
        stage: "Lead",
        source: "YouTube",
      },
      {
        emails: [{ value: "already-on-ylopo@example.com" }],
        tags: ["Buyer"],
        stage: "Spoke",
        source: "Ylopo",
      },
      {
        emails: [{ value: "alerts@example.com" }],
        tags: ["Buyer", "AgentLoft Alerts"],
        stage: "Lead",
        source: "Website",
      },
      {
        emails: [{ value: "seller@example.com" }],
        tags: ["Seller"],
        stage: "Lead",
        source: "Website",
      },
      {
        emails: [{ value: "closed-buyer@example.com" }],
        tags: ["Buyer"],
        stage: "closed",
        source: "Website",
      },
      {
        emails: [{ value: "agentloft-tag@example.com" }],
        tags: ["Buyer", "AgentLoft"],
        stage: "Lead",
        source: "Website",
      },
    ]),
  );
  const lines = [];
  try {
    const code = await runCount(["node", "count-buyers.mjs", "--fixture", fixture], { RUUSTER_EXCLUSION_EMAILS: "already-on-ylopo@example.com" }, {
      log: (line) => lines.push(line),
      error: (line) => lines.push(line),
    });
    assert.equal(code, 0);
    const printed = lines.join("\n");
    const report = JSON.parse(printed);
    assert.equal(report.scanned, 6);
    assert.equal(report.buyers, 5);
    assert.equal(report.eligible, 1);
    assert.equal(report.ineligible["excluded-stage"], 1);
    assert.equal(report.ineligible["agentloft-alerts"], 2);
    assert.equal(report.byStage.Lead, 1);
    assert.equal(report.bySource.YouTube, 1);
    assert.equal(report.exclusionList, 1);
    assert.equal(report.truncated, false);
    assert.ok(!printed.includes(SECRET));
    assert.ok(!printed.includes(NAME));
    assert.ok(!printed.includes("702-555-0100"));
    assert.ok(!printed.includes("line-1"));
    assert.ok(!printed.includes("already-on-ylopo@example.com"));
    assert.ok(!printed.includes("seller@example.com"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("paging stays on the read client and stops at a foreign next link", async () => {
  const pages = [
    {
      people: [{ emails: [{ value: "a@example.com" }], tags: ["Buyer"], stage: "Lead", source: "YouTube" }],
      _metadata: { next: "https://api.followupboss.com/v1/people?next=2" },
    },
    {
      people: [{ emails: [{ value: "b@example.com" }], tags: ["Buyer"], stage: "Lead", source: "YouTube" }],
      _metadata: {},
    },
  ];
  let calls = 0;
  const client = {
    async getJson() {
      calls += 1;
      return { ok: true, status: 200, body: pages[calls - 1] };
    },
  };
  const page = await readPeople(client);
  assert.equal(calls, 2);
  assert.equal(page.people.length, 2);
  assert.equal(page.truncated, false);
  assert.equal("post" in client, false);

  const recovered = await readPeople({
    async getJson(path) {
      if (path.includes("fields=")) return { ok: false, status: 400, reason: "fub_400" };
      return {
        ok: true,
        status: 200,
        body: { people: [{ emails: [{ value: "a@example.com" }], tags: ["Buyer"], stage: "Lead", source: "YouTube" }] },
      };
    },
  });
  assert.equal(recovered.people.length, 1);

  await assert.rejects(
    () =>
      readPeople({
        async getJson() {
          return {
            ok: true,
            status: 200,
            body: { people: [], _metadata: { next: "https://evil.example/v1/people" } },
          };
        },
      }),
    /non-FUB/,
  );
});

await run();
