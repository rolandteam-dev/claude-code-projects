#!/usr/bin/env node
/**
 * Matcher for the AgentLoft → YouTube source fix.
 * No network, no API key, no person names.
 *
 *   npm run fub-source-fix:test
 */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { cronAuthorized } from "../../src/lib/fubSourceFix/auth.ts";
import {
  SOURCE_FIX_ASSIGNEE_EMAIL,
  SOURCE_FIX_TASK_NAME,
  YOUTUBE_SOURCE,
  YOUTUBE_TAG,
  assigneeIdFromUsers,
  decideSourceFix,
  extractPeopleCreatedIds,
  findOpenSourceFixTask,
  isAgentLoftSource,
  isDryRun,
  isRecentCreated,
  isYouTubeSource,
  referrerHostIsYouTube,
  shouldInspectEvents,
  sourceFixTaskBody,
  taskUserIdFromEnv,
  updatePayload,
  verifyFubSignature,
  youtubeUtmInUrl,
} from "../../src/lib/fubSourceFix/match.ts";
import { clearTaskAssigneeCache, ensureSourceFixTask, fixPersonById, scanCreatedSince, BACKFILL_PACE_MS, FUB_RETRY_CAP_MS, retryWaitMs } from "../../src/lib/fubSourceFix/run.ts";

const GUIDE =
  "https://therolandteam.com/moving-to-las-vegas-relocation-guide?utm_source=youtube";

/** AgentLoft General Inquiry, the shape that lands on person 102019. */
function generalInquiry(pageUrl = GUIDE) {
  return {
    id: 9001,
    personId: 102019,
    created: "2026-12-07T16:40:00Z",
    source: "TheRolandTeam.com",
    type: "General Inquiry",
    message: "Relocation guide",
    pageTitle: "Moving to Las Vegas Relocation Guide",
    pageUrl,
    pageDuration: 0,
    property: null,
  };
}

/** FUB pixel pageview. Often arrives about a minute later and can be backdated. */
function viewedPage({ pageUrl = "https://therolandteam.com/moving-to-las-vegas-relocation-guide", referrer, created = "2026-12-07T16:39:10Z" } = {}) {
  return {
    id: 9002,
    personId: 102019,
    created,
    source: "TheRolandTeam.com",
    type: "Viewed Page",
    pageTitle: "Moving to Las Vegas Relocation Guide",
    pageUrl,
    pageDuration: 42,
    referrer: referrer ?? null,
  };
}

let passed = 0;
const queue = [];
function test(name, fn) {
  queue.push([name, fn]);
}

test("utm_source=youtube on the relocation guide URL", () => {
  assert.equal(youtubeUtmInUrl(GUIDE), true);
});

test("utm value is case-insensitive and may be a youtube prefix", () => {
  assert.equal(
    youtubeUtmInUrl("https://therolandteam.com/moving-to-las-vegas-relocation-guide?utm_source=YouTube"),
    true,
  );
  assert.equal(
    youtubeUtmInUrl("https://therolandteam.com/x?utm_medium=social&utm_source=youtube_shorts"),
    true,
  );
  assert.equal(youtubeUtmInUrl("https://therolandteam.com/x?UTM_SOURCE=YOUTUBE"), true);
  assert.equal(youtubeUtmInUrl("https://therolandteam.com/x?utm_source=youtube%5Fshorts"), true);
});

test("other utm sources and lookalike values do not match", () => {
  assert.equal(youtubeUtmInUrl("https://therolandteam.com/x?utm_source=google"), false);
  assert.equal(youtubeUtmInUrl("https://therolandteam.com/x?utm_source=facebook"), false);
  assert.equal(youtubeUtmInUrl("https://therolandteam.com/x?utm_source=notyoutube"), false);
  assert.equal(youtubeUtmInUrl("https://therolandteam.com/x?utm_source=youtub"), false);
  assert.equal(youtubeUtmInUrl("https://therolandteam.com/x?utm_medium=youtube"), false);
  assert.equal(youtubeUtmInUrl("https://therolandteam.com/utm_source=youtube"), false);
  assert.equal(youtubeUtmInUrl(""), false);
  assert.equal(youtubeUtmInUrl(null), false);
});

test("utm on a property URL counts the same as pageUrl", () => {
  const propertyUrl =
    "https://therolandteam.com/listings/123?utm_source=youtube_shorts&utm_campaign=guide";
  assert.equal(youtubeUtmInUrl(propertyUrl), true);
});

test("youtube referrer hosts, including www and subdomains", () => {
  assert.equal(referrerHostIsYouTube("https://youtube.com/"), true);
  assert.equal(referrerHostIsYouTube("https://www.youtube.com/watch?v=abc"), true);
  assert.equal(referrerHostIsYouTube("https://m.youtube.com/watch?v=abc"), true);
  assert.equal(referrerHostIsYouTube("https://youtu.be/dQw4w9WgXcQ"), true);
  assert.equal(referrerHostIsYouTube("http://music.youtube.com/watch?v=1"), true);
  assert.equal(referrerHostIsYouTube("https://www.youtu.be/abc"), true);
});

test("non-youtube referrers do not match, even if the path mentions youtube", () => {
  assert.equal(referrerHostIsYouTube("https://www.google.com/"), false);
  assert.equal(referrerHostIsYouTube("https://google.com/url?q=https://youtube.com/watch"), false);
  assert.equal(referrerHostIsYouTube("https://notyoutube.com/"), false);
  assert.equal(referrerHostIsYouTube("https://youtube.com.evil.example/"), false);
  assert.equal(referrerHostIsYouTube("https://evil.example/youtube.com"), false);
  assert.equal(referrerHostIsYouTube("youtube"), false);
  assert.equal(referrerHostIsYouTube(""), false);
  assert.equal(referrerHostIsYouTube(null), false);
});

test("source guard accepts only the AgentLoft website source", () => {
  assert.equal(isAgentLoftSource("TheRolandTeam.com"), true);
  assert.equal(isAgentLoftSource("therolandteam.com"), true);
  assert.equal(isAgentLoftSource("  THEROLANDTEAM.COM  "), true);
  assert.equal(isAgentLoftSource("The Roland Team Website"), false);
  assert.equal(isAgentLoftSource("Zillow"), false);
  assert.equal(isAgentLoftSource("YouTube"), false);
  assert.equal(isAgentLoftSource("TheRolandTeam.com extra"), false);
  assert.equal(isAgentLoftSource(""), false);
  assert.equal(isAgentLoftSource(null), false);
  assert.equal(isAgentLoftSource(undefined), false);
});

test("already-YouTube is an exact source match, case-insensitive", () => {
  assert.equal(isYouTubeSource("YouTube"), true);
  assert.equal(isYouTubeSource("youtube"), true);
  assert.equal(isYouTubeSource(" YouTube "), true);
  assert.equal(isYouTubeSource("YouTube Organic"), false);
  assert.equal(isYouTubeSource("TheRolandTeam.com"), false);
  assert.equal(isYouTubeSource(null), false);
});

test("General Inquiry with utm_source=youtube switches an AgentLoft person", () => {
  const d = decideSourceFix({ source: "TheRolandTeam.com" }, [generalInquiry()]);
  assert.deepEqual(d, { action: "update", via: "utm" });
});

test("utm on the property URL is enough", () => {
  const event = {
    type: "Property Inquiry",
    source: "TheRolandTeam.com",
    pageUrl: null,
    property: {
      street: "1 Example St",
      url: "https://therolandteam.com/listings/1?utm_source=YouTube",
    },
  };
  const d = decideSourceFix({ source: "therolandteam.com" }, [event]);
  assert.equal(d.action, "update");
  assert.equal(d.via, "utm");
});

test("a pixel Viewed Page with a youtube referrer switches, even without utm", () => {
  const d = decideSourceFix({ source: "TheRolandTeam.com" }, [
    generalInquiry("https://therolandteam.com/moving-to-las-vegas-relocation-guide"),
    viewedPage({ referrer: "https://www.youtube.com/" }),
  ]);
  assert.deepEqual(d, { action: "update", via: "referrer" });
});

test("youtu.be and m.youtube.com referrers on Viewed Page count", () => {
  assert.equal(
    decideSourceFix({ source: "TheRolandTeam.com" }, [viewedPage({ referrer: "https://youtu.be/abc" })]).via,
    "referrer",
  );
  assert.equal(
    decideSourceFix({ source: "TheRolandTeam.com" }, [viewedPage({ referrer: "https://m.youtube.com/watch?v=1" })]).via,
    "referrer",
  );
});

test("a youtube referrer on a non-pixel event does not count", () => {
  const inquiry = generalInquiry("https://therolandteam.com/moving-to-las-vegas-relocation-guide");
  inquiry.referrer = "https://www.youtube.com/";
  const d = decideSourceFix({ source: "TheRolandTeam.com" }, [inquiry]);
  assert.deepEqual(d, { action: "skip", reason: "no-signal" });
});

test("Viewed Page referrer field aliases", () => {
  const base = viewedPage();
  delete base.referrer;
  assert.equal(
    decideSourceFix({ source: "TheRolandTeam.com" }, [{ ...base, referer: "https://youtube.com/" }]).via,
    "referrer",
  );
  assert.equal(
    decideSourceFix({ source: "TheRolandTeam.com" }, [{ ...base, pageReferrer: "https://youtube.com/watch" }]).via,
    "referrer",
  );
});

test("no youtube signal stays a no-signal skip so the cron can recheck", () => {
  const d = decideSourceFix({ source: "TheRolandTeam.com" }, [
    generalInquiry("https://therolandteam.com/moving-to-las-vegas-relocation-guide"),
    viewedPage({ referrer: "https://www.google.com/" }),
  ]);
  assert.deepEqual(d, { action: "skip", reason: "no-signal" });
});

test("any other source is never updated, even with a youtube utm", () => {
  for (const source of ["Zillow", "The Roland Team Website", "SOI", "YouTube Organic", ""]) {
    const d = decideSourceFix({ source }, [generalInquiry()]);
    assert.equal(d.action, "skip", source);
    assert.equal(d.reason, "not-agentloft", source);
  }
});

test("already YouTube is skipped and events are not required", () => {
  const d = decideSourceFix({ source: "YouTube" }, [generalInquiry()]);
  assert.deepEqual(d, { action: "skip", reason: "already-youtube" });
  assert.equal(shouldInspectEvents({ source: "YouTube" }), false);
  assert.equal(shouldInspectEvents({ source: "TheRolandTeam.com" }), true);
  assert.equal(shouldInspectEvents({ source: "Zillow" }), false);
});

test("the handoff tag is not added again", () => {
  const d = decideSourceFix(
    { source: "TheRolandTeam.com", tags: ["Website", YOUTUBE_TAG] },
    [generalInquiry()],
  );
  assert.deepEqual(d, { action: "skip", reason: "already-tagged" });
  assert.equal(shouldInspectEvents({ source: "TheRolandTeam.com", tags: ["switch source to youtube"] }), false);
  assert.equal(YOUTUBE_TAG, "Switch Source to YouTube");
});

test("utm wins when both signals are present", () => {
  const d = decideSourceFix({ source: "TheRolandTeam.com" }, [
    generalInquiry(),
    viewedPage({ referrer: "https://youtube.com/" }),
  ]);
  assert.deepEqual(d, { action: "update", via: "utm" });
});

test("update payload is only the handoff tag", () => {
  const body = updatePayload();
  assert.deepEqual(body, { tags: [YOUTUBE_TAG] });
  assert.equal(Object.keys(body).length, 1);
  assert.equal("source" in body, false);
  assert.equal(YOUTUBE_TAG, "Switch Source to YouTube");
  assert.equal(isYouTubeSource(YOUTUBE_SOURCE), true);
});

test("the handoff task is a Follow Up due today, assigned by user id", () => {
  const now = new Date("2026-12-07T17:00:00Z");
  const body = sourceFixTaskBody(101921, 42, now);
  assert.deepEqual(body, {
    personId: 101921,
    assignedUserId: 42,
    name: "Change source to YouTube, then remove the tag",
    type: "Follow Up",
    dueDate: "2026-12-07",
  });
  assert.equal(body.name, SOURCE_FIX_TASK_NAME);
  assert.equal(SOURCE_FIX_ASSIGNEE_EMAIL, "robby@therolandteam.com");
});

test("an open task with the exact name blocks a duplicate; a completed one does not", () => {
  const open = { name: SOURCE_FIX_TASK_NAME, isCompleted: 0 };
  const done = { name: SOURCE_FIX_TASK_NAME, isCompleted: 1, completed: "2026-01-01T00:00:00Z" };
  const other = { name: "Call the lead", isCompleted: 0 };
  assert.equal(findOpenSourceFixTask([done, other]), false);
  assert.equal(findOpenSourceFixTask([open]), true);
  assert.equal(findOpenSourceFixTask([{ name: ` ${SOURCE_FIX_TASK_NAME} `, isCompleted: false }]), true);
  assert.equal(findOpenSourceFixTask([{ name: SOURCE_FIX_TASK_NAME.toLowerCase(), isCompleted: 0 }]), false);
});

test("assignee id comes from the matching email, and the env override is a positive integer", () => {
  assert.equal(
    assigneeIdFromUsers({
      users: [
        { id: 3, email: "other@therolandteam.com", status: "Active" },
        { id: 9, email: "Robby@TheRolandTeam.com", status: "Active" },
      ],
    }),
    9,
  );
  assert.equal(assigneeIdFromUsers({ users: [{ id: 9, email: "robby@therolandteam.com", status: "Deleted" }] }), null);
  assert.equal(taskUserIdFromEnv({ FUB_SOURCE_FIX_TASK_USER_ID: "77" }), 77);
  assert.equal(taskUserIdFromEnv({}), null);
  assert.equal(taskUserIdFromEnv({ FUB_SOURCE_FIX_TASK_USER_ID: "nope" }), null);
});

test("signature is HMAC-SHA256 of base64(raw body) with the system key", () => {
  const raw = JSON.stringify({
    eventId: "152d60c0-79da-4018-a9af-28aec8a71c94",
    eventCreated: "2016-12-12T15:19:21+00:00",
    event: "peopleCreated",
    resourceIds: [102019],
    uri: "https://api.followupboss.com/v1/people?id=102019",
  });
  const key = "test-system-key";
  const sig = createHmac("sha256", key).update(Buffer.from(raw, "utf8").toString("base64")).digest("hex");
  assert.equal(verifyFubSignature(raw, sig, key), true);
  assert.equal(verifyFubSignature(raw, sig.toUpperCase(), key), true);
  assert.equal(verifyFubSignature(raw + " ", sig, key), false);
  assert.equal(verifyFubSignature(raw, sig, "other-key"), false);
  assert.equal(verifyFubSignature(raw, "", key), false);
  assert.equal(verifyFubSignature(raw, null, key), false);
  assert.equal(verifyFubSignature(raw, sig, ""), false);
});

test("peopleCreated ids come from resourceIds and the uri", () => {
  assert.deepEqual(
    extractPeopleCreatedIds({
      event: "peopleCreated",
      resourceIds: [102019, "102020"],
      uri: "https://api.followupboss.com/v1/people?id=102019,102020",
    }),
    ["102019", "102020"],
  );
  assert.deepEqual(
    extractPeopleCreatedIds({
      event: "peopleCreated",
      resourceIds: [],
      uri: "https://api.followupboss.com/v1/people?id=102019,102021",
    }),
    ["102019", "102021"],
  );
  assert.deepEqual(extractPeopleCreatedIds({ event: "peopleUpdated", resourceIds: [1] }), ["1"]);
  assert.deepEqual(extractPeopleCreatedIds(null), []);
  assert.deepEqual(extractPeopleCreatedIds({ event: "peopleCreated" }), []);
});

test("dry-run stays on unless the env explicitly turns it off", () => {
  assert.equal(isDryRun({}), true);
  assert.equal(isDryRun({ FUB_SOURCE_FIX_DRY_RUN: "1" }), true);
  assert.equal(isDryRun({ FUB_SOURCE_FIX_DRY_RUN: "true" }), true);
  assert.equal(isDryRun({ FUB_SOURCE_FIX_DRY_RUN: "0" }), false);
  assert.equal(isDryRun({ FUB_SOURCE_FIX_DRY_RUN: "false" }), false);
  assert.equal(isDryRun({ FUB_SOURCE_FIX_DRY_RUN: "off" }), false);
});

test("recent-created window is the last 30 minutes", () => {
  const now = Date.parse("2026-12-07T17:00:00Z");
  const windowMs = 30 * 60 * 1000;
  assert.equal(isRecentCreated("2026-12-07T16:40:00Z", now, windowMs), true);
  assert.equal(isRecentCreated("2026-12-07T16:29:00Z", now, windowMs), false);
  assert.equal(isRecentCreated("2026-12-07T17:00:30Z", now, windowMs), true);
  assert.equal(isRecentCreated("", now, windowMs), false);
  assert.equal(isRecentCreated(null, now, windowMs), false);
});

test("429 wait uses Retry-After, then a capped backoff", () => {
  assert.equal(retryWaitMs("2", 0, 0), 2000);
  assert.equal(retryWaitMs("0", 0, 0), 0);
  assert.equal(retryWaitMs(null, 0, 0), 500);
  assert.equal(retryWaitMs(null, 1, 0), 1000);
  assert.equal(retryWaitMs(null, 2, 0), 2000);
  assert.equal(retryWaitMs("not-a-date", 3, 0), 4000);
  assert.equal(retryWaitMs("120", 0, 0), FUB_RETRY_CAP_MS);
  assert.equal(FUB_RETRY_CAP_MS, 20_000);
  assert.equal(retryWaitMs(new Date(10_000).toUTCString(), 0, 0), 10_000);
});

test("cron auth accepts only the bearer token", () => {
  assert.equal(cronAuthorized("Bearer correct-secret", "correct-secret"), true);
  assert.equal(cronAuthorized("correct-secret", "correct-secret"), false);
  assert.equal(cronAuthorized("Bearer wrong", "correct-secret"), false);
  assert.equal(cronAuthorized(null, "correct-secret"), false);
  assert.equal(cronAuthorized("Bearer correct-secret", ""), false);
  assert.equal(cronAuthorized("Bearer correct-secret", undefined), false);
  assert.equal(cronAuthorized("Bearer ", "correct-secret"), false);
});

const NOW = Date.parse("2026-12-07T17:00:00Z");
const AGENTLOFT_PERSON = {
  id: 102019,
  source: "TheRolandTeam.com",
  created: "2026-12-07T16:50:00Z",
  tags: ["Website"],
};

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * In-memory Follow Up Boss. Records every call. Serves the person, one events
 * page (or two when `next` is set), and accepts the tag PUT.
 */
function fakeFub({ person = AGENTLOFT_PERSON, events = [generalInquiry()], people = null, status = {} } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || "GET";
    calls.push({ method, href: u.href, body: init.body ? String(init.body) : null });
    if (u.pathname === `/v1/people/${person.id}` && method === "GET") {
      return jsonResponse(person, status.person ?? 200);
    }
    if (u.pathname === "/v1/events" && method === "GET") {
      if (u.searchParams.get("next") === "page2") {
        return jsonResponse({ events, _metadata: { next: null } });
      }
      if (status.eventsNext) {
        return jsonResponse({ events: [], _metadata: { next: "page2" } });
      }
      return jsonResponse({ events, _metadata: {} }, status.events ?? 200);
    }
    if (u.pathname === "/v1/people" && method === "GET") {
      return jsonResponse({ people: people ?? [], _metadata: {} });
    }
    if (method === "PUT" && u.pathname === `/v1/people/${person.id}`) {
      return jsonResponse({ id: person.id }, status.put ?? 200);
    }
    if (u.pathname === "/v1/tasks" && method === "GET") {
      return jsonResponse({ tasks: status.tasks ?? [], _metadata: {} });
    }
    if (u.pathname === "/v1/users" && method === "GET") {
      return jsonResponse({
        users: status.users ?? [{ id: 42, email: "robby@therolandteam.com", status: "Active" }],
      });
    }
    if (u.pathname === "/v1/tasks" && method === "POST") {
      return jsonResponse({ id: 9 }, status.taskPost ?? 200);
    }
    return jsonResponse({ error: "unexpected" }, 500);
  };
  return { fetchImpl, calls };
}

function runOpts(fetchImpl, extra = {}) {
  clearTaskAssigneeCache();
  const logs = [];
  return {
    opts: {
      apiKey: "test-key",
      dry: true,
      base: "http://127.0.0.1:9",
      fetchImpl,
      log: (line) => logs.push(line),
      nowMs: NOW,
      env: {},
      ...extra,
    },
    logs,
  };
}

test("dry-run logs the person id and does not PUT", async () => {
  const { fetchImpl, calls } = fakeFub();
  const { opts, logs } = runOpts(fetchImpl, { dry: true });
  const result = await fixPersonById("102019", opts);
  assert.equal(result.action, "update");
  assert.equal(result.via, "utm");
  assert.equal(result.wrote, false);
  assert.equal(calls.some((c) => c.method === "PUT"), false);
  const line = logs.join("\n");
  assert.match(line, /person=102019/);
  assert.match(line, /would tag/);
  assert.match(line, /wouldCreateTask/);
  assert.match(line, /via=utm/);
  assert.equal(line.includes("set source"), false);
  assert.equal(line.includes("therolandteam.com"), false);
  assert.equal(line.toLowerCase().includes("robby@"), false);
  assert.equal(line.includes("utm_source"), false);
  assert.equal(line.includes("Robert"), false);
  assert.equal(calls.some((c) => c.method === "POST"), false);
});

test("apply PUTs only the tag", async () => {
  const { fetchImpl, calls } = fakeFub();
  const { opts } = runOpts(fetchImpl, { dry: false });
  const result = await fixPersonById("102019", opts);
  assert.equal(result.wrote, true);
  const put = calls.find((c) => c.method === "PUT");
  assert.ok(put, "expected a PUT");
  assert.match(put.href, /\/v1\/people\/102019\?mergeTags=true/);
  const body = JSON.parse(put.body);
  assert.deepEqual(body, { tags: ["Switch Source to YouTube"] });
  assert.equal(Object.keys(body).length, 1);
  assert.equal("source" in body, false);
  const post = calls.find((c) => c.method === "POST");
  assert.ok(post, "expected a task");
  assert.match(post.href, /\/v1\/tasks$/);
  const task = JSON.parse(post.body);
  assert.deepEqual(task, {
    personId: 102019,
    assignedUserId: 42,
    name: "Change source to YouTube, then remove the tag",
    type: "Follow Up",
    dueDate: "2026-12-07",
  });
  assert.equal(result.task, "created");
});

test("an existing tag is not written again", async () => {
  const { fetchImpl, calls } = fakeFub({
    person: { ...AGENTLOFT_PERSON, tags: ["Website", "Switch Source to YouTube"] },
  });
  const { opts } = runOpts(fetchImpl, { dry: false });
  const result = await fixPersonById("102019", opts);
  assert.equal(result.reason, "already-tagged");
  assert.equal(result.wrote, false);
  assert.equal(calls.some((c) => c.method === "PUT"), false);
  assert.equal(calls.some((c) => c.href.includes("/v1/events")), false);
});

test("a 429 waits for Retry-After and then tags", async () => {
  let eventCalls = 0;
  const sleeps = [];
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || "GET";
    calls.push({ method, body: init.body ? String(init.body) : null });
    if (u.pathname === "/v1/people/102019" && method === "GET") return jsonResponse(AGENTLOFT_PERSON);
    if (u.pathname === "/v1/events") {
      eventCalls++;
      if (eventCalls === 1) return new Response("slow", { status: 429, headers: { "Retry-After": "0" } });
      return jsonResponse({ events: [generalInquiry()], _metadata: {} });
    }
    if (method === "PUT") return jsonResponse({ id: 102019 });
    return jsonResponse({ error: "unexpected" }, 500);
  };
  const { opts } = runOpts(fetchImpl, {
    dry: false,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  const result = await fixPersonById("102019", opts);
  assert.equal(result.wrote, true);
  assert.deepEqual(sleeps, [0]);
  const put = calls.find((c) => c.method === "PUT");
  assert.deepEqual(JSON.parse(put.body), { tags: ["Switch Source to YouTube"] });
});

test("a 429 without Retry-After backs off, then gives up", async () => {
  const sleeps = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || "GET";
    if (u.pathname === "/v1/people/102019" && method === "GET") return jsonResponse(AGENTLOFT_PERSON);
    return new Response("", { status: 429 });
  };
  const { opts } = runOpts(fetchImpl, {
    dry: false,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  const result = await fixPersonById("102019", opts);
  assert.equal(result.reason, "events");
  assert.equal(result.wrote, false);
  assert.deepEqual(sleeps, [500, 1000, 2000, 4000, 8000]);
});

test("the backfill pace waits before each Follow Up Boss call", async () => {
  const sleeps = [];
  const { fetchImpl } = fakeFub();
  const { opts } = runOpts(fetchImpl, {
    dry: true,
    paceMs: BACKFILL_PACE_MS,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  await fixPersonById("102019", opts);
  assert.equal(BACKFILL_PACE_MS, 250);
  assert.deepEqual(sleeps, [BACKFILL_PACE_MS, BACKFILL_PACE_MS, BACKFILL_PACE_MS, BACKFILL_PACE_MS]);
});

test("an open handoff task is not created again, and the tag is still added", async () => {
  const { fetchImpl, calls } = fakeFub({
    status: { tasks: [{ name: "Change source to YouTube, then remove the tag", isCompleted: 0 }] },
  });
  const { opts, logs } = runOpts(fetchImpl, { dry: false });
  const result = await fixPersonById("102019", opts);
  assert.equal(result.wrote, true);
  assert.equal(result.task, "exists");
  assert.equal(calls.some((c) => c.method === "POST"), false);
  assert.match(logs.join("\n"), /task exists person=102019/);
});

test("a completed handoff task does not block a new one", async () => {
  const { fetchImpl, calls } = fakeFub({
    status: {
      tasks: [{ name: "Change source to YouTube, then remove the tag", isCompleted: 1, completed: "2026-01-01T00:00:00Z" }],
    },
  });
  const { opts } = runOpts(fetchImpl, { dry: false });
  const result = await fixPersonById("102019", opts);
  assert.equal(result.task, "created");
  assert.equal(calls.filter((c) => c.method === "POST").length, 1);
});

test("a missing assignee still tags and does not post a task", async () => {
  const { fetchImpl, calls } = fakeFub({ status: { users: [] } });
  const { opts, logs } = runOpts(fetchImpl, { dry: false });
  const result = await fixPersonById("102019", opts);
  assert.equal(result.wrote, true);
  assert.equal(result.task, "skipped");
  assert.equal(calls.some((c) => c.method === "POST"), false);
  const line = logs.join("\n");
  assert.match(line, /task skipped person=102019 no assignee/);
  assert.equal(line.toLowerCase().includes("robby@"), false);
});

test("FUB_SOURCE_FIX_TASK_USER_ID assigns the task without listing users", async () => {
  let userGets = 0;
  const { fetchImpl, calls } = fakeFub();
  const wrapped = async (url, init) => {
    if (new URL(url).pathname === "/v1/users") userGets++;
    return fetchImpl(url, init);
  };
  const { opts } = runOpts(wrapped, { dry: false, env: { FUB_SOURCE_FIX_TASK_USER_ID: "77" } });
  const result = await fixPersonById("102019", opts);
  assert.equal(result.task, "created");
  assert.equal(userGets, 0);
  const task = JSON.parse(calls.find((c) => c.method === "POST").body);
  assert.equal(task.assignedUserId, 77);
});

test("the assignee lookup is cached across people", async () => {
  let userGets = 0;
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || "GET";
    if (u.pathname === "/v1/users") {
      userGets++;
      return jsonResponse({ users: [{ id: 42, email: "robby@therolandteam.com", status: "Active" }] });
    }
    if (u.pathname.startsWith("/v1/people/") && method === "GET") {
      return jsonResponse({ ...AGENTLOFT_PERSON, id: Number(u.pathname.split("/").pop()) });
    }
    if (u.pathname === "/v1/events") return jsonResponse({ events: [generalInquiry()], _metadata: {} });
    if (u.pathname === "/v1/tasks" && method === "GET") return jsonResponse({ tasks: [] });
    if (method === "PUT" || method === "POST") return jsonResponse({ id: 1 });
    return jsonResponse({ error: "unexpected" }, 500);
  };
  const { opts } = runOpts(fetchImpl, { dry: false });
  await fixPersonById("102019", opts);
  await fixPersonById("102020", opts);
  assert.equal(userGets, 1);
});

test("ensure-task posts for an already-tagged person who has no open task", async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || "GET";
    calls.push({ method, href: u.href, body: init.body ? String(init.body) : null });
    if (u.pathname === "/v1/people/101921" && method === "GET") {
      return jsonResponse({ id: 101921, source: "TheRolandTeam.com", tags: ["Switch Source to YouTube"] });
    }
    if (u.pathname === "/v1/tasks" && method === "GET") return jsonResponse({ tasks: [] });
    if (u.pathname === "/v1/users") {
      return jsonResponse({ users: [{ id: 42, email: "robby@therolandteam.com", status: "Active" }] });
    }
    if (method === "POST") return jsonResponse({ id: 9 });
    return jsonResponse({ error: "unexpected" }, 500);
  };
  const { opts, logs } = runOpts(fetchImpl, { dry: false });
  const result = await ensureSourceFixTask("101921", opts);
  assert.deepEqual(result, { personId: "101921", task: "created" });
  assert.equal(calls.some((c) => c.method === "PUT"), false);
  const task = JSON.parse(calls.find((c) => c.method === "POST").body);
  assert.equal(task.personId, 101921);
  assert.equal(task.name, "Change source to YouTube, then remove the tag");
  assert.equal(logs.join("\n").includes("robby@"), false);
});

test("ensure-task dry-run logs wouldCreateTask and skips a person without the tag", async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || "GET";
    calls.push({ method, body: init.body ? String(init.body) : null });
    if (u.pathname === "/v1/people/101921") {
      return jsonResponse({ id: 101921, source: "TheRolandTeam.com", tags: ["Switch Source to YouTube"] });
    }
    if (u.pathname === "/v1/people/101922") {
      return jsonResponse({ id: 101922, source: "TheRolandTeam.com", tags: ["Website"] });
    }
    if (u.pathname === "/v1/tasks") return jsonResponse({ tasks: [] });
    if (u.pathname === "/v1/users") {
      return jsonResponse({ users: [{ id: 42, email: "robby@therolandteam.com" }] });
    }
    if (method === "POST") return jsonResponse({ id: 9 });
    return jsonResponse({ error: "unexpected" }, 500);
  };
  const dry = runOpts(fetchImpl, { dry: true });
  const preview = await ensureSourceFixTask("101921", dry.opts);
  assert.equal(preview.task, "would-create");
  assert.match(dry.logs.join("\n"), /person=101921 wouldCreateTask/);
  assert.equal(calls.some((c) => c.method === "POST"), false);
  const missing = runOpts(fetchImpl, { dry: false });
  const skipped = await ensureSourceFixTask("101922", missing.opts);
  assert.equal(skipped.task, "no-tag");
  assert.equal(calls.some((c) => c.method === "POST"), false);
});

test("another source is not read for events and is not written", async () => {
  const { fetchImpl, calls } = fakeFub({
    person: { id: 80, source: "Zillow", created: "2026-12-07T16:50:00Z", tags: [] },
  });
  const { opts } = runOpts(fetchImpl, { dry: false });
  const result = await fixPersonById("80", opts);
  assert.deepEqual(result, { personId: "80", action: "skip", reason: "not-agentloft", wrote: false });
  assert.equal(calls.some((c) => c.href.includes("/v1/events")), false);
  assert.equal(calls.some((c) => c.method === "PUT"), false);
});

test("an existing YouTube source is left alone", async () => {
  const { fetchImpl, calls } = fakeFub({
    person: { id: 81, source: "YouTube", created: "2026-12-07T16:50:00Z", tags: [] },
  });
  const { opts } = runOpts(fetchImpl, { dry: false });
  const result = await fixPersonById("81", opts);
  assert.equal(result.reason, "already-youtube");
  assert.equal(result.wrote, false);
  assert.equal(calls.some((c) => c.method === "PUT"), false);
  assert.equal(calls.some((c) => c.href.includes("/v1/events")), false);
});

test("no youtube signal does not write", async () => {
  const { fetchImpl, calls } = fakeFub({
    events: [
      generalInquiry("https://therolandteam.com/moving-to-las-vegas-relocation-guide"),
      viewedPage({ referrer: "https://www.google.com/" }),
    ],
  });
  const { opts } = runOpts(fetchImpl, { dry: false });
  const result = await fixPersonById("102019", opts);
  assert.equal(result.reason, "no-signal");
  assert.equal(result.wrote, false);
  assert.equal(calls.some((c) => c.method === "PUT"), false);
});

test("event pagination follows the next cursor", async () => {
  const { fetchImpl, calls } = fakeFub({ status: { eventsNext: true } });
  const { opts } = runOpts(fetchImpl, { dry: true });
  const result = await fixPersonById("102019", opts);
  assert.equal(result.via, "utm");
  assert.equal(calls.filter((c) => c.href.includes("/v1/events")).length, 2);
});

test("the recent scan only switches AgentLoft people created inside the window", async () => {
  const people = [
    AGENTLOFT_PERSON,
    { id: 50, source: "Zillow", created: "2026-12-07T16:45:00Z", tags: [] },
    { id: 77, source: "TheRolandTeam.com", created: "2026-12-07T16:00:00Z", tags: [] },
  ];
  const { fetchImpl, calls } = fakeFub({ people });
  const { opts, logs } = runOpts(fetchImpl, { dry: true });
  const summary = await scanCreatedSince(NOW - 30 * 60 * 1000, opts);
  assert.deepEqual(summary.personIds, ["102019"]);
  assert.equal(summary.wouldUpdate, 1);
  assert.equal(summary.updated, 0);
  assert.equal(summary.dryRun, true);
  assert.equal(calls.some((c) => c.method === "PUT"), false);
  assert.equal(calls.some((c) => c.href.includes("/people/77")), false);
  assert.equal(logs.join("\n").includes("person=77"), false);
  const list = calls.find((c) => c.method === "GET" && c.href.includes("/v1/people?"));
  assert.ok(list);
  const listUrl = new URL(list.href);
  assert.equal(listUrl.searchParams.get("sort"), "-created");
  assert.equal(listUrl.searchParams.get("limit"), "100");
});

for (const [name, fn] of queue) {
  try {
    await fn();
  } catch (err) {
    console.error(`not ok  ${name}`);
    throw err;
  }
  passed++;
  console.log(`ok  ${name}`);
}

console.log(`\n${passed} passed`);
