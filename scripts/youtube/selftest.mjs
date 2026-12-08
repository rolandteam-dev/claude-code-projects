#!/usr/bin/env node
/**
 * YouTube relocation lead. Checks validation and the Follow Up Boss payload.
 * Mocks fetch. Creates no contact and does not call the network.
 *
 *   npm run youtube:test
 */
import assert from "node:assert/strict";
import { YOUTUBE_SOURCE } from "../../src/lib/fubSourceFix/match.ts";
import {
  PINNED_VIDEO_ID,
  YOUTUBE_CANONICAL,
  YOUTUBE_FUB_SOURCE,
  YOUTUBE_FUB_TAGS,
  youtubeConsent,
  youtubeContact,
  youtubeCopy,
  youtubeErrors,
  youtubeSections,
  youtubeSeo,
} from "../../src/content/youtubeRelocation.ts";
import { prepareYoutubeLead, submitYoutubeLead, youtubeFubLead } from "../../src/lib/youtube/lead.ts";

const PAGE = `${YOUTUBE_CANONICAL}?utm_source=youtube&utm_medium=video&v=${PINNED_VIDEO_ID}`;

let passed = 0;
const queue = [];
function test(name, fn) {
  queue.push(async () => {
    await fn();
    passed++;
    console.log(`ok  ${name}`);
  });
}

function stringsIn(value, out = []) {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) value.forEach((item) => stringsIn(item, out));
  else if (value && typeof value === "object") Object.values(value).forEach((item) => stringsIn(item, out));
  return out;
}

function validBody(over = {}) {
  return {
    firstName: "Ada",
    lastName: "Lovelace",
    email: "Ada@Example.com",
    phone: "(702) 555-0100",
    timeline: "Just researching",
    moveFrom: "California",
    consent: true,
    company: "",
    video: PINNED_VIDEO_ID,
    page: PAGE,
    ...over,
  };
}

test("copy stays inside the content rules", () => {
  const copy = stringsIn({
    youtubeCopy,
    youtubeSections,
    youtubeConsent,
    youtubeErrors,
    youtubeSeo,
    youtubeContact,
    YOUTUBE_FUB_SOURCE,
    YOUTUBE_FUB_TAGS,
  });
  assert.ok(copy.length > 20);
  const fullTitle = `${youtubeSeo.title} | The Roland Team`;
  assert.ok(fullTitle.length <= 60, fullTitle);
  assert.ok(youtubeSeo.description.length <= 155, String(youtubeSeo.description.length));
  assert.equal(youtubeContact.phoneDisplay, "(702) 830-9366");
  assert.equal(YOUTUBE_FUB_SOURCE, "YouTube");
  assert.equal(YOUTUBE_FUB_SOURCE, YOUTUBE_SOURCE);

  for (const value of copy) {
    assert.equal(value.includes("\u2014"), false, `em dash: ${value}`);
    assert.equal(value.includes("\u2013"), false, `en dash: ${value}`);
    assert.equal(/Heavyweight Agent/i.test(value), false, value);
    assert.equal(/Lightweight Fees/i.test(value), false, value);
    assert.equal(/family-friendly|safe neighborhood/i.test(value), false, value);
    assert.equal(/Pecos|5860|89120/.test(value), false, value);
    assert.equal(/[\u{1F300}-\u{1FAFF}]/u.test(value), false, value);
    const withoutLicense = value.replace("Brokerage: LPT Realty", "");
    assert.equal(/\bbroker\b/i.test(withoutLicense), false, value);
    assert.equal(/\bowner\b/i.test(value), false, value);
  }
});

test("validation rejects an incomplete lead and does not call FUB", async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Response("{}", { status: 200 });
  };
  process.env.FUB_API_KEY = "test-key";
  try {
    const cases = [
      [{ ...validBody(), firstName: "  " }, youtubeErrors.firstName],
      [{ ...validBody(), lastName: "" }, youtubeErrors.lastName],
      [{ ...validBody(), email: "not-an-email" }, youtubeErrors.email],
      [{ ...validBody(), phone: "555" }, youtubeErrors.phone],
      [{ ...validBody(), phone: "" }, youtubeErrors.phone],
      [{ ...validBody(), consent: false }, youtubeErrors.consent],
      [{ ...validBody(), consent: "true" }, youtubeErrors.consent],
    ];
    for (const [body, error] of cases) {
      const result = await submitYoutubeLead(body);
      assert.equal(result.ok, false);
      assert.equal(result.error, error);
      assert.equal(result.status, 400);
    }
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.FUB_API_KEY;
  }
});

test("honeypot skips FUB and looks successful", async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Response("{}", { status: 200 });
  };
  process.env.FUB_API_KEY = "test-key";
  try {
    const result = await submitYoutubeLead(validBody({ company: "Acme Bots" }));
    assert.deepEqual(result, { ok: true, skipped: true });
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.FUB_API_KEY;
  }
});

test("payload source is YouTube, with the video, UTM, and no assignee", async () => {
  const realFetch = globalThis.fetch;
  /** @type {RequestInit | undefined} */
  let init;
  let called = "";
  globalThis.fetch = async (url, options) => {
    called = String(url);
    init = options;
    return new Response("{}", { status: 200 });
  };
  process.env.FUB_API_KEY = "test-key-not-real";
  process.env.FUB_X_SYSTEM = "TheRolandTeamWebsite";
  process.env.FUB_X_SYSTEM_KEY = "test-system-key";
  try {
    const result = await submitYoutubeLead(validBody());
    assert.deepEqual(result, { ok: true, skipped: false });
    assert.equal(called, "https://api.followupboss.com/v1/events");
    assert.equal(init?.method, "POST");
    const headers = /** @type {Record<string, string>} */ (init?.headers);
    assert.equal(headers["Content-Type"], "application/json");
    assert.equal(headers["X-System"], "TheRolandTeamWebsite");
    assert.equal(headers["X-System-Key"], "test-system-key");
    assert.match(headers.Authorization, /^Basic /);

    const body = JSON.parse(String(init?.body));
    assert.equal(body.source, "YouTube");
    assert.equal(body.system, "The Roland Team Website");
    assert.equal(body.type, "Registration");
    assert.equal(body.pageUrl, PAGE);
    assert.equal(body.person.sourceUrl, PAGE);
    assert.equal(body.person.firstName, "Ada");
    assert.equal(body.person.lastName, "Lovelace");
    assert.equal(body.person.emails[0].value, "ada@example.com");
    assert.equal(body.person.phones[0].value, "(702) 555-0100");
    assert.deepEqual(body.person.tags, ["Relocation Guide", "YouTube"]);
    assert.equal("assignedUserId" in body.person, false);
    assert.equal(body.person.addresses, undefined);
    assert.equal(body.campaign.source, "youtube");
    assert.equal(body.campaign.medium, "video");
    assert.equal(body.campaign.content, PINNED_VIDEO_ID);
    assert.match(body.message, /Channel: YouTube/);
    assert.match(body.message, new RegExp(`From video: https://youtu.be/${PINNED_VIDEO_ID}`));
    assert.match(body.message, /UTM: utm_source=youtube utm_medium=video/);
    assert.match(body.message, /Timeline: Just researching/);
    assert.match(body.message, /Moving from: California/);
    assert.match(body.message, /Page: https:\/\/app\.therolandteam\.com\/youtube\/moving-to-las-vegas/);
    assert.equal(body.message.includes("\u2014") || body.message.includes("\u2013"), false);
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.FUB_API_KEY;
    delete process.env.FUB_X_SYSTEM;
    delete process.env.FUB_X_SYSTEM_KEY;
  }
});

test("a different video id and a foreign utm are kept, and the source stays YouTube", async () => {
  const realFetch = globalThis.fetch;
  /** @type {string | undefined} */
  let raw;
  globalThis.fetch = async (_url, options) => {
    raw = String(options?.body);
    return new Response("{}", { status: 200 });
  };
  process.env.FUB_API_KEY = "test-key-not-real";
  try {
    const page = `${YOUTUBE_CANONICAL}?utm_source=facebook&utm_campaign=spring&v=abcdefghijk`;
    const result = await submitYoutubeLead(
      validBody({
        page,
        video: PINNED_VIDEO_ID,
        timeline: "not a real option",
        moveFrom: "",
      }),
    );
    assert.equal(result.ok, true);
    const body = JSON.parse(raw);
    assert.equal(body.source, "YouTube");
    assert.equal(body.pageUrl, page);
    assert.equal(body.person.sourceUrl, page);
    assert.equal(body.campaign.source, "facebook");
    assert.equal(body.campaign.campaign, "spring");
    assert.equal(body.campaign.content, "abcdefghijk");
    assert.equal(body.campaign.medium, undefined);
    assert.match(body.message, /From video: https:\/\/youtu\.be\/abcdefghijk/);
    assert.equal(body.message.includes("Timeline:"), false);
    assert.equal(body.message.includes("Moving from:"), false);
    assert.equal("assignedUserId" in body.person, false);
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.FUB_API_KEY;
  }
});

test("a page on another host is dropped and the pinned video is the default", async () => {
  const prepared = prepareYoutubeLead(
    validBody({
      page: "https://evil.example/phish?utm_source=spam&v=zzzzzzzz",
      video: "nope",
      timeline: "",
      moveFrom: "",
    }),
  );
  assert.equal(prepared.ok, true);
  assert.equal(prepared.skipped, false);
  assert.equal(prepared.lead.pageUrl, "");
  assert.equal(prepared.lead.videoId, PINNED_VIDEO_ID);
  assert.deepEqual(prepared.lead.utm, {});
  const event = youtubeFubLead(prepared.lead);
  assert.equal(event.source, "YouTube");
  assert.equal(event.pageUrl, YOUTUBE_CANONICAL);
  assert.equal(event.sourceUrl, YOUTUBE_CANONICAL);
  assert.equal(String(event.message).includes("evil.example"), false);
  assert.equal(event.assignedUserId, undefined);
});

test("missing FUB key does not call the network", async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    throw new Error("network");
  };
  delete process.env.FUB_API_KEY;
  try {
    const result = await submitYoutubeLead(validBody());
    assert.equal(result.ok, false);
    assert.equal(result.status, 502);
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a FUB error is a 502 and still does not leave the mock", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("nope", { status: 500 });
  process.env.FUB_API_KEY = "test-key-not-real";
  try {
    const result = await submitYoutubeLead(validBody());
    assert.equal(result.ok, false);
    assert.equal(result.status, 502);
    assert.equal(result.error, youtubeErrors.crm);
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.FUB_API_KEY;
  }
});

test("the app host allowlist includes the YouTube page and not the marketing blog", async () => {
  const { appHostToolAllowed } = await import("../../src/lib/appHost.ts");
  assert.equal(appHostToolAllowed("/youtube/moving-to-las-vegas"), true);
  assert.equal(appHostToolAllowed("/youtube/moving-to-las-vegas/thank-you"), true);
  assert.equal(appHostToolAllowed("/contact"), true);
  assert.equal(appHostToolAllowed("/portal"), true);
  assert.equal(appHostToolAllowed("/blog"), false);
  assert.equal(appHostToolAllowed("/youtube-fake"), false);
});

for (const job of queue) {
  await job();
}
console.log(`\n${passed} passed`);
