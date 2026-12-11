/**
 * Public YouTube channel feed for Mike Roland - The Roland Team.
 * No API key: the Atom feed returns the latest 15 uploads.
 * Cached for one hour via fetch `revalidate`. A failed read keeps the last
 * good list in memory and otherwise returns nothing, so the embed stays quiet.
 */

export const DEFAULT_YOUTUBE_CHANNEL_ID = "UCK4Efthaql_d3h1iKsDaATQ";
export const DEFAULT_YOUTUBE_LIMIT = 6;
export const MAX_YOUTUBE_LIMIT = 15;
export const YOUTUBE_FEED_REVALIDATE_SECONDS = 3600;
export const SUBSCRIBE_URL = "https://www.youtube.com/@MikeRoland-TheRolandTeam?sub_confirmation=1";

const CHANNEL_ID = /^UC[\w-]{22}$/;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export type YouTubeVideo = {
  id: string;
  title: string;
  url: string;
  publishedAt: string;
  thumbnailUrl: string;
};

type FeedCache = { videos: YouTubeVideo[] };

const memoryCache: FeedCache = { videos: [] };

export function youtubeChannelId(raw: string | undefined = process.env.YOUTUBE_CHANNEL_ID): string {
  const id = (raw ?? "").trim();
  return CHANNEL_ID.test(id) ? id : DEFAULT_YOUTUBE_CHANNEL_ID;
}

export function youtubeFeedUrl(channelId: string = youtubeChannelId()): string {
  return `https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(channelId)}`;
}

function codePoint(n: number): string {
  if (!Number.isInteger(n) || n < 0 || n > 0x10ffff) return "";
  return String.fromCodePoint(n);
}

/** Decode a single XML text node. CDATA is returned as written. Ampersand is last. */
export function decodeXmlText(value: string): string {
  const trimmed = value.trim();
  const cdata = trimmed.match(/^<!\[CDATA\[([\s\S]*?)\]\]>$/);
  if (cdata) return cdata[1];
  return trimmed
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => codePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => codePoint(Number(dec)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

export function clampVideoLimit(raw: string | string[] | undefined): number {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (value == null || value.trim() === "") return DEFAULT_YOUTUBE_LIMIT;
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n) || n < 1) return DEFAULT_YOUTUBE_LIMIT;
  return Math.min(n, MAX_YOUTUBE_LIMIT);
}

/** Pacific calendar date, e.g. "Dec 5, 2026". Empty when the timestamp is unusable. */
export function formatVideoDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Los_Angeles",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    })
      .formatToParts(date)
      .map((part) => [part.type, part.value]),
  );
  const month = MONTHS[Number(parts.month) - 1];
  const day = Number(parts.day);
  if (!month || !day || !parts.year) return "";
  return `${month} ${day}, ${parts.year}`;
}

function tagText(block: string, tag: string): string {
  const match = block.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`));
  return match ? decodeXmlText(match[1]) : "";
}

function alternateHref(block: string): string {
  const tags = block.match(/<link\b[^>]*>/gi) ?? [];
  for (const tag of tags) {
    const rel = tag.match(/\brel="([^"]*)"/)?.[1];
    const href = tag.match(/\bhref="([^"]*)"/)?.[1];
    if (href && rel === "alternate") return decodeXmlText(href);
  }
  return "";
}

/** Only https links on youtube.com become the click target. */
function watchUrl(id: string, href: string): string {
  const fallback = `https://www.youtube.com/watch?v=${encodeURIComponent(id)}`;
  if (!href) return fallback;
  try {
    const url = new URL(href);
    const host = url.hostname.toLowerCase();
    if (url.protocol !== "https:") return fallback;
    if (host !== "www.youtube.com" && host !== "youtube.com" && host !== "youtu.be") return fallback;
    return url.href;
  } catch {
    return fallback;
  }
}

/** Thumbnails stay on YouTube's image host. Anything else uses the standard still. */
function thumbnailUrl(id: string, raw: string | undefined): string {
  const fallback = `https://i.ytimg.com/vi/${encodeURIComponent(id)}/hqdefault.jpg`;
  if (!raw) return fallback;
  try {
    const url = new URL(decodeXmlText(raw));
    const host = url.hostname.toLowerCase();
    if (url.protocol !== "https:") return fallback;
    if (host !== "ytimg.com" && !host.endsWith(".ytimg.com")) return fallback;
    return url.href;
  } catch {
    return fallback;
  }
}

/** Newest first. Entries without a video id are dropped. */
export function parseYouTubeFeed(xml: string): YouTubeVideo[] {
  const videos: YouTubeVideo[] = [];
  for (const part of xml.split(/<entry\b[^>]*>/i).slice(1)) {
    const block = part.split(/<\/entry>/i)[0] ?? "";
    const id = tagText(block, "yt:videoId");
    const title = tagText(block, "title");
    if (!id || !title) continue;
    const thumb = block.match(/<media:thumbnail\b[^>]*\burl="([^"]+)"/i)?.[1];
    videos.push({
      id,
      title,
      url: watchUrl(id, alternateHref(block)),
      publishedAt: tagText(block, "published"),
      thumbnailUrl: thumbnailUrl(id, thumb),
    });
  }
  videos.sort((a, b) => {
    const at = Date.parse(a.publishedAt);
    const bt = Date.parse(b.publishedAt);
    if (Number.isNaN(at) && Number.isNaN(bt)) return 0;
    if (Number.isNaN(at)) return 1;
    if (Number.isNaN(bt)) return -1;
    return bt - at;
  });
  return videos;
}

async function readYouTubeFeed(): Promise<string> {
  const res = await fetch(youtubeFeedUrl(), {
    next: { revalidate: YOUTUBE_FEED_REVALIDATE_SECONDS },
    signal: AbortSignal.timeout(8000),
    headers: { Accept: "application/atom+xml, application/xml, text/xml" },
  });
  if (!res.ok) throw new Error(`YouTube feed HTTP ${res.status}`);
  return res.text();
}

/**
 * Latest uploads, sliced to `limit` (default 6, max 15).
 * Pass `readFeed` in tests. Production reads the public Atom feed, which
 * Next caches for `YOUTUBE_FEED_REVALIDATE_SECONDS`. A non-200 or a network
 * error does not replace a list we already parsed.
 */
export async function loadYouTubeVideos(
  limit: number,
  options?: {
    cache?: FeedCache;
    readFeed?: () => Promise<string>;
  },
): Promise<YouTubeVideo[]> {
  const cache = options?.cache ?? memoryCache;
  const readFeed = options?.readFeed ?? readYouTubeFeed;
  const capped = clampVideoLimit(String(limit));
  try {
    const videos = parseYouTubeFeed(await readFeed());
    if (videos.length === 0) throw new Error("YouTube feed contained no videos");
    cache.videos = videos;
    return videos.slice(0, capped);
  } catch (err) {
    if (!options?.readFeed) {
      console.error("YouTube feed unavailable:", err instanceof Error ? err.message : err);
    }
    return cache.videos.slice(0, capped);
  }
}
