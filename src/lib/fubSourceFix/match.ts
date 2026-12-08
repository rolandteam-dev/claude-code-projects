/**
 * Pure rules for the AgentLoft → YouTube source fix.
 *
 * AgentLoft files every therolandteam.com lead as source "TheRolandTeam.com",
 * including visitors who arrived from a YouTube link. The YouTube signal is not
 * on the person: it is on an event pageUrl (`utm_source=youtube`) or, rarely,
 * on a pixel "Viewed Page" referrer (youtube.com / youtu.be). Follow Up Boss
 * only accepts `source` when the person is created, so a match adds the tag
 * below and a teammate changes the source by hand.
 *
 * Signature check follows Follow Up Boss's webhook guide: HMAC-SHA256 of
 * base64(raw body), keyed with the X-System-Key, hex-encoded, compared to the
 * FUB-Signature header. https://docs.followupboss.com/reference/webhooks-guide
 */
import { createHmac, timingSafeEqual } from "crypto";

/** Source value we leave alone. Follow Up Boss will not change this on PUT. */
export const YOUTUBE_SOURCE = "YouTube";
/**
 * One tag name. A teammate switches the source by hand, then removes the tag.
 * Present on the person means the handoff is already queued.
 */
export const YOUTUBE_TAG = "Switch Source to YouTube";

/** How far back the cron looks. The pixel often lands about a minute late. */
export const RECENT_WINDOW_MS = 30 * 60 * 1000;

const AGENTLOFT_SOURCE = "therolandteam.com";

export type FubEvent = {
  type?: string | null;
  source?: string | null;
  pageUrl?: string | null;
  property?: { url?: string | null } | Array<{ url?: string | null }> | null;
  referrer?: string | null;
  referer?: string | null;
  pageReferrer?: string | null;
  referrerUrl?: string | null;
  referringUrl?: string | null;
};

export type SourceDecision =
  | { action: "update"; via: "utm" | "referrer" }
  | { action: "skip"; reason: "already-youtube" | "already-tagged" | "not-agentloft" | "no-signal" };

export function isAgentLoftSource(source: string | null | undefined): boolean {
  if (typeof source !== "string") return false;
  return source.trim().toLowerCase() === AGENTLOFT_SOURCE;
}

export function isYouTubeSource(source: string | null | undefined): boolean {
  if (typeof source !== "string") return false;
  return source.trim().toLowerCase() === YOUTUBE_SOURCE.toLowerCase();
}

/** True when the handoff tag is already on the person. Comparison ignores case. */
export function hasSwitchTag(tags: unknown): boolean {
  if (!Array.isArray(tags)) return false;
  const want = YOUTUBE_TAG.toLowerCase();
  return tags.some((tag) => typeof tag === "string" && tag.trim().toLowerCase() === want);
}

/**
 * Events are worth reading only for an AgentLoft person who is not already
 * YouTube and does not already carry the handoff tag.
 */
export function shouldInspectEvents(
  person: { source?: string | null; tags?: unknown } | null | undefined,
): boolean {
  if (!person || isYouTubeSource(person.source) || hasSwitchTag(person.tags)) return false;
  return isAgentLoftSource(person.source);
}

/**
 * True when a URL's utm_source value starts with "youtube"
 * (youtube, YouTube, youtube_shorts, …). The parameter name is case-insensitive.
 * A lookalike path segment is not a query parameter and does not match.
 */
export function youtubeUtmInUrl(raw: string | null | undefined): boolean {
  if (typeof raw !== "string" || !raw) return false;
  return utmSourceValues(raw).some((value) => value.trim().toLowerCase().startsWith("youtube"));
}

export function referrerHostIsYouTube(referrer: string | null | undefined): boolean {
  if (typeof referrer !== "string" || !referrer.trim()) return false;
  const host = hostnameOf(referrer.trim());
  if (!host) return false;
  return isYouTubeHost(host);
}

export function isPixelEvent(event: { type?: string | null } | null | undefined): boolean {
  return typeof event?.type === "string" && event.type.trim().toLowerCase() === "viewed page";
}

export function decideSourceFix(
  person: { source?: string | null; tags?: unknown } | null | undefined,
  events: readonly FubEvent[] | null | undefined,
): SourceDecision {
  const source = person?.source;
  if (isYouTubeSource(source)) return { action: "skip", reason: "already-youtube" };
  if (hasSwitchTag(person?.tags)) return { action: "skip", reason: "already-tagged" };
  if (!isAgentLoftSource(source)) return { action: "skip", reason: "not-agentloft" };

  let viaReferrer = false;
  for (const event of events ?? []) {
    if (eventHasYouTubeUtm(event)) return { action: "update", via: "utm" };
    // The pixel referrer is a real signal, but Follow Up Boss rarely sends the
    // field. The utm on pageUrl is the match that usually fires.
    if (isPixelEvent(event) && pixelReferrerIsYouTube(event)) viaReferrer = true;
  }
  if (viaReferrer) return { action: "update", via: "referrer" };
  return { action: "skip", reason: "no-signal" };
}

/**
 * Body for PUT /v1/people/:id?mergeTags=true. Tags only: Follow Up Boss ignores
 * `source` and `sourceUrl` on update. mergeTags keeps every existing tag.
 */
export function updatePayload(): { tags: string[] } {
  return { tags: [YOUTUBE_TAG] };
}

/** Task a teammate works, then deletes the tag. Exact name is the dedupe key. */
export const SOURCE_FIX_TASK_NAME = "Change source to YouTube, then remove the tag";
export const SOURCE_FIX_TASK_TYPE = "Follow Up";
/** Assignee for that task. Resolved to a user id at runtime. */
export const SOURCE_FIX_ASSIGNEE_EMAIL = "robby@therolandteam.com";

export type SourceFixTaskBody = {
  personId: number;
  assignedUserId: number;
  name: string;
  type: string;
  dueDate: string;
};

/** Las Vegas calendar day, YYYY-MM-DD. Same zone the other Follow Up Boss tasks use. */
export function taskDueDate(now: Date): string {
  return now.toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" });
}

export function sourceFixTaskBody(personId: number, assignedUserId: number, now: Date): SourceFixTaskBody {
  return {
    personId,
    assignedUserId,
    name: SOURCE_FIX_TASK_NAME,
    type: SOURCE_FIX_TASK_TYPE,
    dueDate: taskDueDate(now),
  };
}

/** Positive FUB_SOURCE_FIX_TASK_USER_ID, or null when unset or not an integer. */
export function taskUserIdFromEnv(env: NodeJS.ProcessEnv): number | null {
  const raw = env.FUB_SOURCE_FIX_TASK_USER_ID;
  if (typeof raw !== "string" || !raw.trim()) return null;
  const n = Number(raw.trim());
  if (!Number.isInteger(n) || n <= 0) return null;
  return n;
}

/** True when an open task already uses the exact handoff name. Completed tasks do not count. */
export function findOpenSourceFixTask(tasks: unknown): boolean {
  if (!Array.isArray(tasks)) return false;
  return tasks.some((task) => {
    if (!task || typeof task !== "object") return false;
    const record = task as { name?: unknown; isCompleted?: unknown; completed?: unknown };
    if (typeof record.name !== "string" || record.name.trim() !== SOURCE_FIX_TASK_NAME) return false;
    return taskIsOpen(record);
  });
}

/** User id whose email matches, ignoring case. Deleted users are skipped. */
export function assigneeIdFromUsers(payload: unknown, email: string = SOURCE_FIX_ASSIGNEE_EMAIL): number | null {
  const users =
    payload && typeof payload === "object" && Array.isArray((payload as { users?: unknown }).users)
      ? (payload as { users: unknown[] }).users
      : [];
  const want = email.trim().toLowerCase();
  for (const user of users) {
    if (!user || typeof user !== "object") continue;
    const record = user as { id?: unknown; email?: unknown; status?: unknown };
    if (typeof record.email !== "string" || record.email.trim().toLowerCase() !== want) continue;
    if (typeof record.status === "string" && record.status.trim().toLowerCase() === "deleted") continue;
    const id = positiveInt(record.id);
    if (id) return id;
  }
  return null;
}

function taskIsOpen(task: { isCompleted?: unknown; completed?: unknown }): boolean {
  if (typeof task.completed === "string" && task.completed.trim()) return false;
  const flag = task.isCompleted;
  return flag !== true && flag !== 1 && flag !== "1";
}

function positiveInt(value: unknown): number | null {
  if (typeof value === "boolean" || value == null) return null;
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value.trim()) : Number.NaN;
  if (!Number.isInteger(n) || n <= 0) return null;
  return n;
}

/**
 * Dry-run is the default. Writes happen only when FUB_SOURCE_FIX_DRY_RUN is
 * explicitly 0, false, off, or no. Unset and "1" both stay dry.
 */
export function isDryRun(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.FUB_SOURCE_FIX_DRY_RUN;
  const v = (typeof raw === "string" ? raw : "").trim().toLowerCase();
  return v !== "0" && v !== "false" && v !== "off" && v !== "no";
}

/** Person.created falls inside [now - window, now + 5 minutes of clock skew]. */
export function isRecentCreated(
  created: string | null | undefined,
  nowMs: number,
  windowMs: number,
): boolean {
  if (typeof created !== "string" || !created) return false;
  const t = Date.parse(created);
  if (!Number.isFinite(t)) return false;
  return t >= nowMs - windowMs && t <= nowMs + 5 * 60 * 1000;
}

/**
 * FUB signs the raw body: hex HMAC-SHA256 of base64(body), key = X-System-Key.
 * Comparison is case-insensitive and constant-time. A missing key or header fails.
 */
export function verifyFubSignature(
  rawBody: string,
  signature: string | null | undefined,
  systemKey: string | null | undefined,
): boolean {
  if (!signature || !systemKey) return false;
  const provided = signature.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(provided)) return false;
  const mac = createHmac("sha256", systemKey)
    .update(Buffer.from(rawBody, "utf8").toString("base64"))
    .digest("hex");
  return timingSafeEqual(Buffer.from(provided, "utf8"), Buffer.from(mac, "utf8"));
}

/** resourceIds, plus ids carried on the event uri (`?id=` or `/people/1,2`). */
export function extractPeopleCreatedIds(payload: unknown): string[] {
  const ids = new Set<string>();
  const push = (value: unknown) => {
    if (value === null || value === undefined) return;
    const s = String(value).trim();
    if (/^\d+$/.test(s)) ids.add(s);
  };
  if (!payload || typeof payload !== "object") return [];
  const record = payload as { resourceIds?: unknown; uri?: unknown };
  if (Array.isArray(record.resourceIds)) {
    for (const id of record.resourceIds) push(id);
  }
  if (typeof record.uri === "string" && record.uri) {
    try {
      const url = new URL(record.uri, "https://api.followupboss.com");
      const queryIds = url.searchParams.get("id");
      if (queryIds) for (const id of queryIds.split(",")) push(id);
      const path = url.pathname.match(/\/people\/([0-9,]+)/);
      if (path) for (const id of path[1].split(",")) push(id);
    } catch {
      // A bad uri contributes no ids. resourceIds above still stand.
    }
  }
  return [...ids];
}

function utmSourceValues(raw: string): string[] {
  const values: string[] = [];
  const collect = (params: URLSearchParams) => {
    for (const [key, value] of params) {
      if (key.toLowerCase() === "utm_source") values.push(value);
    }
  };
  try {
    const url = new URL(raw, "https://placeholder.local");
    collect(url.searchParams);
    const hash = url.hash.replace(/^#/, "");
    if (hash.includes("=")) collect(new URLSearchParams(hash.replace(/^\?/, "")));
  } catch {
    // Fall through to the raw scan.
  }
  const re = /[?&#]utm_source=([^&#]*)/gi;
  for (const match of raw.matchAll(re)) {
    values.push(safeDecode(match[1] ?? ""));
  }
  return values;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, " "));
  } catch {
    return value;
  }
}

function hostnameOf(value: string): string | null {
  const attempts = /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? [value] : [value, `https://${value}`];
  for (const attempt of attempts) {
    try {
      const host = new URL(attempt).hostname;
      if (host) return host;
    } catch {
      // try the next shape
    }
  }
  return null;
}

function isYouTubeHost(host: string): boolean {
  const normalized = host.toLowerCase().replace(/\.+$/, "");
  if (normalized === "youtube.com" || normalized === "youtu.be") return true;
  return normalized.endsWith(".youtube.com") || normalized.endsWith(".youtu.be");
}

function eventHasYouTubeUtm(event: FubEvent): boolean {
  return pageUrls(event).some((url) => youtubeUtmInUrl(url));
}

function pageUrls(event: FubEvent): string[] {
  const urls: string[] = [];
  if (typeof event.pageUrl === "string") urls.push(event.pageUrl);
  const property = event.property;
  if (Array.isArray(property)) {
    for (const item of property) {
      if (typeof item?.url === "string") urls.push(item.url);
    }
  } else if (property && typeof property.url === "string") {
    urls.push(property.url);
  }
  return urls;
}

const REFERRER_FIELDS = ["referrer", "referer", "pageReferrer", "referrerUrl", "referringUrl"] as const;

function pixelReferrerIsYouTube(event: FubEvent): boolean {
  const record = event as Record<string, unknown>;
  for (const field of REFERRER_FIELDS) {
    const value = record[field];
    if (typeof value === "string" && referrerHostIsYouTube(value)) return true;
  }
  return false;
}
