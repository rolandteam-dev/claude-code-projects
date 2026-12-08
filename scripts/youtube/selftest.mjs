#!/usr/bin/env node
/**
 * Parser, limit, fallback, and framing checks for the YouTube embed.
 * No network. The live feed is verified separately against the dev server.
 *
 *   npm run youtube:test
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  DEFAULT_YOUTUBE_CHANNEL_ID,
  DEFAULT_YOUTUBE_LIMIT,
  MAX_YOUTUBE_LIMIT,
  SUBSCRIBE_URL,
  YOUTUBE_FEED_REVALIDATE_SECONDS,
  clampVideoLimit,
  decodeXmlText,
  formatVideoDate,
  loadYouTubeVideos,
  parseYouTubeFeed,
  youtubeChannelId,
  youtubeFeedUrl,
} from "../../src/lib/youtube/feed.ts";
import { YOUTUBE_COPY } from "../../src/lib/youtube/copy.ts";
import {
  YOUTUBE_EMBED_PATH,
  youtubeEmbedContentSecurityPolicy,
  youtubeEmbedHeaders,
} from "../../src/lib/youtube/frame.ts";

let passed = 0;
const queue = [];

function test(name, fn) {
  queue.push(
    Promise.resolve()
      .then(fn)
      .then(() => {
        passed++;
        console.log(`ok  ${name}`);
      }),
  );
}

const FIXTURE = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/" xmlns="http://www.w3.org/2005/Atom">
 <title>Mike Roland - The Roland Team</title>
 <entry>
  <id>yt:video:olderVid0001</id>
  <yt:videoId>olderVid0001</yt:videoId>
  <title>Older walkthrough</title>
  <link rel="alternate" href="https://www.youtube.com/watch?v=olderVid0001"/>
  <published>2026-11-01T18:00:00+00:00</published>
  <media:group>
   <media:title>Older walkthrough</media:title>
   <media:thumbnail url="https://i2.ytimg.com/vi/olderVid0001/hqdefault.jpg" width="480" height="360"/>
   <media:description>Shopping &amp; dining, not a title.</media:description>
  </media:group>
 </entry>
 <entry>
  <id>yt:video:YmimHsVtOIo</id>
  <yt:videoId>YmimHsVtOIo</yt:videoId>
  <title>Tom &amp; Jerry&#39;s &#x26; Henderson &lt;2027&gt;</title>
  <link rel="alternate" href="https://www.youtube.com/watch?v=YmimHsVtOIo"/>
  <published>2026-12-05T18:00:39+00:00</published>
  <media:group>
   <media:thumbnail url="https://i2.ytimg.com/vi/YmimHsVtOIo/hqdefault.jpg" width="480" height="360"/>
  </media:group>
 </entry>
 <entry>
  <title>Missing a video id</title>
  <published>2026-12-06T00:00:00+00:00</published>
 </entry>
 <entry>
  <yt:videoId>badLink00abc</yt:videoId>
  <title>Ignored destination</title>
  <link rel="alternate" href="https://evil.example/watch?v=badLink00abc"/>
  <published>2026-10-01T00:00:00+00:00</published>
  <media:group>
   <media:thumbnail url="https://evil.example/track.jpg" width="1" height="1"/>
  </media:group>
 </entry>
</feed>`;

test("decodes XML entities and CDATA without eating ampersands twice", () => {
  assert.equal(decodeXmlText("Tom &amp; Jerry&#39;s &#x26; Henderson &lt;2027&gt;"), "Tom & Jerry's & Henderson <2027>");
  assert.equal(decodeXmlText("<![CDATA[Cash & Homes]]>"), "Cash & Homes");
  assert.equal(decodeXmlText("&quot;Henderson&quot;"), '"Henderson"');
  assert.equal(decodeXmlText("ok &#1114112;"), "ok ");
});

test("parses the Atom feed, newest first, and skips entries without a video id", () => {
  const videos = parseYouTubeFeed(FIXTURE);
  assert.equal(videos.length, 3);
  assert.deepEqual(videos[0], {
    id: "YmimHsVtOIo",
    title: "Tom & Jerry's & Henderson <2027>",
    url: "https://www.youtube.com/watch?v=YmimHsVtOIo",
    publishedAt: "2026-12-05T18:00:39+00:00",
    thumbnailUrl: "https://i2.ytimg.com/vi/YmimHsVtOIo/hqdefault.jpg",
  });
  assert.equal(videos[1].id, "olderVid0001");
  assert.equal(videos[1].title, "Older walkthrough");
  assert.equal(videos[2].id, "badLink00abc");
  assert.equal(videos[2].url, "https://www.youtube.com/watch?v=badLink00abc");
  assert.equal(videos[2].thumbnailUrl, "https://i.ytimg.com/vi/badLink00abc/hqdefault.jpg");
});

test("formats the publish date in Pacific time", () => {
  assert.equal(formatVideoDate("2026-12-05T18:00:39+00:00"), "Dec 5, 2026");
  assert.equal(formatVideoDate("not-a-date"), "");
});

test("limits default to 6 and cap at the 15-video feed", () => {
  assert.equal(DEFAULT_YOUTUBE_LIMIT, 6);
  assert.equal(MAX_YOUTUBE_LIMIT, 15);
  assert.equal(clampVideoLimit(undefined), 6);
  assert.equal(clampVideoLimit(""), 6);
  assert.equal(clampVideoLimit("nope"), 6);
  assert.equal(clampVideoLimit("0"), 6);
  assert.equal(clampVideoLimit("-4"), 6);
  assert.equal(clampVideoLimit("12"), 12);
  assert.equal(clampVideoLimit("15"), 15);
  assert.equal(clampVideoLimit("99"), 15);
  assert.equal(clampVideoLimit(["12"]), 12);
});

test("channel id defaults and ignores a blank or malformed override", () => {
  assert.equal(DEFAULT_YOUTUBE_CHANNEL_ID, "UCK4Efthaql_d3h1iKsDaATQ");
  assert.equal(youtubeChannelId(undefined), DEFAULT_YOUTUBE_CHANNEL_ID);
  assert.equal(youtubeChannelId("  "), DEFAULT_YOUTUBE_CHANNEL_ID);
  assert.equal(youtubeChannelId("not-a-channel"), DEFAULT_YOUTUBE_CHANNEL_ID);
  assert.equal(youtubeChannelId("UCabcdefghijklmnopqrstuv"), "UCabcdefghijklmnopqrstuv");
  assert.equal(
    youtubeFeedUrl("UCK4Efthaql_d3h1iKsDaATQ"),
    "https://www.youtube.com/feeds/videos.xml?channel_id=UCK4Efthaql_d3h1iKsDaATQ",
  );
});

test("a failed read keeps the last good videos and otherwise returns nothing", async () => {
  const cache = { videos: [] };
  const empty = await loadYouTubeVideos(6, {
    cache,
    readFeed: async () => {
      throw new Error("youtube down");
    },
  });
  assert.deepEqual(empty, []);

  const first = await loadYouTubeVideos(1, { cache, readFeed: async () => FIXTURE });
  assert.equal(first.length, 1);
  assert.equal(first[0].id, "YmimHsVtOIo");

  const again = await loadYouTubeVideos(6, {
    cache,
    readFeed: async () => {
      throw new Error("youtube down");
    },
  });
  assert.equal(again.length, 3);
  assert.equal(again[0].id, "YmimHsVtOIo");
  assert.equal(again[1].id, "olderVid0001");
});

test("an empty 200 does not replace the last good list", async () => {
  const cache = { videos: [] };
  await loadYouTubeVideos(6, { cache, readFeed: async () => FIXTURE });
  const kept = await loadYouTubeVideos(6, {
    cache,
    readFeed: async () => "<feed></feed>",
  });
  assert.equal(kept.length, 3);
  assert.equal(kept[0].id, "YmimHsVtOIo");
});

test("the feed is cached for one hour and the subscribe link is the public channel", () => {
  assert.equal(YOUTUBE_FEED_REVALIDATE_SECONDS, 3600);
  assert.equal(SUBSCRIBE_URL, "https://www.youtube.com/@MikeRoland-TheRolandTeam?sub_confirmation=1");
});

test("visible copy does not call Mike a broker or an owner", () => {
  for (const [key, value] of Object.entries(YOUTUBE_COPY)) {
    assert.equal(/\bbroker(?:ed|age)?\b/i.test(value), false, key);
    assert.equal(/\bowner\b/i.test(value), false, key);
  }
  assert.match(YOUTUBE_COPY.heading, /Mike Roland/);
  assert.equal(YOUTUBE_COPY.subscribe, "Subscribe on YouTube");
});

test("the embed route allows framing only from the AgentLoft hosts", () => {
  const csp = youtubeEmbedContentSecurityPolicy();
  assert.equal(csp, "frame-ancestors https://therolandteam.com https://www.therolandteam.com");
  assert.equal(csp.includes("*"), false);
  const headers = youtubeEmbedHeaders();
  assert.equal(headers.length, 1);
  assert.equal(headers[0].key, "Content-Security-Policy");
  assert.equal(headers[0].value, csp);
  assert.equal(
    headers.some((header) => header.key.toLowerCase() === "x-frame-options"),
    false,
  );
  assert.equal(YOUTUBE_EMBED_PATH, "/embed/youtube");
});

test("next.config sets those headers on the embed route and does not send X-Frame-Options", () => {
  const source = readFileSync(new URL("../../next.config.ts", import.meta.url), "utf8");
  assert.match(source, /youtubeEmbedHeaders\(/);
  assert.match(source, /YOUTUBE_EMBED_PATH/);
  assert.equal(/["']X-Frame-Options["']/i.test(source), false);
});

await Promise.all(queue);
console.log(`\n${passed} passed`);
