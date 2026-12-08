/**
 * Follow Up Boss reads and the one write that tags an AgentLoft lead for a
 * hand source change. Callers pass `dry: true` to log the person id and skip
 * the PUT. Nothing here logs a name, email, phone, or page URL.
 *
 * 429s honor Retry-After, then exponential backoff. The backfill also waits
 * between calls so a multi-day scan does not trip the limit in the first place.
 */
import { FUB_BASE, fubHeaders } from "@/lib/homeowners/fubMap";
import {
  RECENT_WINDOW_MS,
  SOURCE_FIX_ASSIGNEE_EMAIL,
  assigneeIdFromUsers,
  decideSourceFix,
  findOpenSourceFixTask,
  hasSwitchTag,
  shouldInspectEvents,
  sourceFixTaskBody,
  taskUserIdFromEnv,
  updatePayload,
  type FubEvent,
} from "./match";

/** Pause between Follow Up Boss calls during a multi-day backfill. */
export const BACKFILL_PACE_MS = 250;
/** Cap a single 429 wait so a cron invocation can still finish. */
export const FUB_RETRY_CAP_MS = 20_000;
const MAX_RETRIES = 5;
const BACKOFF_BASE_MS = 500;

export type FixResult = {
  personId: string;
  action: "update" | "skip" | "error";
  reason?:
    | "already-youtube"
    | "already-tagged"
    | "not-agentloft"
    | "no-signal"
    | "missing"
    | "events"
    | "put"
    | "person"
    | "not-configured"
    | "bad-id";
  via?: "utm" | "referrer";
  wrote: boolean;
  /** Set only when a tag was applied or would be, and we considered the task. */
  task?: TaskOutcome;
};

export type TaskOutcome = "created" | "would-create" | "exists" | "skipped" | "error" | "no-tag";

export type EnsureTaskResult = {
  personId: string;
  task: TaskOutcome;
};

export type FixSummary = {
  dryRun: boolean;
  scanned: number;
  checked: number;
  updated: number;
  wouldUpdate: number;
  noSignal: number;
  alreadyYouTube: number;
  alreadyTagged: number;
  otherSource: number;
  errors: number;
  truncated: boolean;
  personIds: string[];
};

export type RunOptions = {
  apiKey: string;
  dry: boolean;
  /** Override the API origin. Production uses https://api.followupboss.com. */
  base?: string;
  fetchImpl?: typeof fetch;
  log?: (line: string) => void;
  nowMs?: number;
  windowMs?: number;
  maxPages?: number;
  /** Wait this long before each Follow Up Boss call. The backfill sets it. */
  paceMs?: number;
  /** Test hook. Production sleeps for real. */
  sleep?: (ms: number) => Promise<void>;
  /** Defaults to process.env. Tests pass a stand-in so the assignee override is local. */
  env?: NodeJS.ProcessEnv;
};

type FubPerson = {
  id?: number | string;
  source?: string | null;
  created?: string | null;
  tags?: unknown;
};

const EVENT_PAGES = 20;
/** Successful lookup, or null after a failed lookup. undefined means not loaded. */
let cachedAssignee: number | null | undefined;

export function clearTaskAssigneeCache(): void {
  cachedAssignee = undefined;
}

export function resolveFubBase(explicit?: string): string {
  const raw = (explicit || process.env.FUB_API_BASE || FUB_BASE).trim().replace(/\/$/, "");
  const withProto = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  const url = new URL(withProto);
  const host = url.hostname;
  const local = host === "127.0.0.1" || host === "localhost";
  if (host !== "api.followupboss.com" && !local) throw new Error("FUB API base is not allowed");
  if (url.protocol !== "https:" && !local) throw new Error("FUB API base is not allowed");
  return url.origin;
}

export function summarize(results: FixResult[], dryRun: boolean, extra?: { truncated?: boolean; scanned?: number }): FixSummary {
  return {
    dryRun,
    scanned: extra?.scanned ?? results.length,
    checked: results.length,
    updated: results.filter((r) => r.wrote).length,
    wouldUpdate: results.filter((r) => r.action === "update" && !r.wrote).length,
    noSignal: results.filter((r) => r.reason === "no-signal").length,
    alreadyYouTube: results.filter((r) => r.reason === "already-youtube").length,
    alreadyTagged: results.filter((r) => r.reason === "already-tagged").length,
    otherSource: results.filter((r) => r.reason === "not-agentloft").length,
    errors: results.filter((r) => r.action === "error").length,
    truncated: extra?.truncated ?? false,
    personIds: results.filter((r) => r.action === "update").map((r) => r.personId),
  };
}

export async function fixPersonIds(ids: string[], opts: RunOptions): Promise<FixResult[]> {
  const out: FixResult[] = [];
  for (const id of ids) out.push(await fixPersonById(id, opts));
  return out;
}

export async function fixPersonById(personId: string, opts: RunOptions): Promise<FixResult> {
  const id = String(personId).trim();
  const log = opts.log ?? defaultLog;
  if (!/^\d+$/.test(id)) return { personId: id, action: "error", reason: "bad-id", wrote: false };
  if (!opts.apiKey?.trim()) {
    log("fub-source-fix: FUB_API_KEY is not set");
    return { personId: id, action: "error", reason: "not-configured", wrote: false };
  }
  let res: Response;
  try {
    res = await fubFetch(opts, `${resolveFubBase(opts.base)}/v1/people/${id}`);
  } catch {
    log(`fub-source-fix: error person=${id} person`);
    return { personId: id, action: "error", reason: "person", wrote: false };
  }
  if (res.status === 404) {
    await discard(res);
    return { personId: id, action: "skip", reason: "missing", wrote: false };
  }
  if (!res.ok) {
    await discard(res);
    log(`fub-source-fix: error person=${id} person status=${res.status}`);
    return { personId: id, action: "error", reason: "person", wrote: false };
  }
  const person = (await res.json()) as FubPerson;
  return fixPersonRecord(id, person, opts);
}

/**
 * People created at or after `sinceMs`, newest first
 * (`GET /v1/people?sort=-created&limit=100`). Stops once a page walks past the cutoff.
 */
export async function scanCreatedSince(sinceMs: number, opts: RunOptions): Promise<FixSummary> {
  const log = opts.log ?? defaultLog;
  const dry = opts.dry;
  if (!opts.apiKey?.trim()) {
    log("fub-source-fix: FUB_API_KEY is not set");
    return summarize([{ personId: "0", action: "error", reason: "not-configured", wrote: false }], dry);
  }
  const nowMs = opts.nowMs ?? Date.now();
  const maxPages = opts.maxPages ?? 5;
  const base = resolveFubBase(opts.base);
  const results: FixResult[] = [];
  let truncated = false;
  let next: string | null = null;

  for (let page = 0; page < maxPages; page++) {
    const url = new URL(`${base}/v1/people`);
    url.searchParams.set("limit", "100");
    url.searchParams.set("sort", "-created");
    if (next) url.searchParams.set("next", next);
    let res: Response;
    try {
      res = await fubFetch(opts, url.toString());
    } catch {
      log("fub-source-fix: error people");
      results.push({ personId: "0", action: "error", reason: "person", wrote: false });
      break;
    }
    if (!res.ok) {
      await discard(res);
      log(`fub-source-fix: error people status=${res.status}`);
      results.push({ personId: "0", action: "error", reason: "person", wrote: false });
      break;
    }
    const data = (await res.json()) as {
      people?: FubPerson[];
      _metadata?: { next?: string | null };
    };
    const people = Array.isArray(data.people) ? data.people : [];
    if (people.length === 0) break;

    let hitOlder = false;
    for (const person of people) {
      const created = typeof person.created === "string" ? person.created : null;
      const stamp = created ? Date.parse(created) : NaN;
      if (Number.isFinite(stamp) && stamp < sinceMs) {
        hitOlder = true;
        break;
      }
      if (!Number.isFinite(stamp) || stamp > nowMs + 5 * 60 * 1000) continue;
      const id = String(person.id ?? "").trim();
      if (!/^\d+$/.test(id)) continue;
      results.push(await fixPersonRecord(id, person, opts));
    }

    next = data._metadata?.next ? String(data._metadata.next) : null;
    if (hitOlder || !next) break;
    if (page === maxPages - 1) truncated = true;
  }

  if (truncated) log("fub-source-fix: stopped at page cap");
  return summarize(results, dry, { truncated, scanned: results.length });
}

export async function scanRecent(opts: RunOptions): Promise<FixSummary> {
  const nowMs = opts.nowMs ?? Date.now();
  const windowMs = opts.windowMs ?? RECENT_WINDOW_MS;
  return scanCreatedSince(nowMs - windowMs, { ...opts, nowMs, maxPages: opts.maxPages ?? 5 });
}

async function fixPersonRecord(personId: string, person: FubPerson, opts: RunOptions): Promise<FixResult> {
  const log = opts.log ?? defaultLog;
  if (!shouldInspectEvents(person)) {
    const decision = decideSourceFix(person, []);
    return {
      personId,
      action: "skip",
      reason: decision.action === "skip" ? decision.reason : "not-agentloft",
      wrote: false,
    };
  }

  let events: FubEvent[];
  try {
    events = await listEvents(personId, opts);
  } catch {
    return { personId, action: "error", reason: "events", wrote: false };
  }

  const decision = decideSourceFix(person, events);
  if (decision.action !== "update") {
    return { personId, action: "skip", reason: decision.reason, wrote: false };
  }

  if (opts.dry) {
    log(`fub-source-fix: dry-run person=${personId} would tag via=${decision.via}`);
    const task = await createTaskIfMissing(personId, opts);
    return { personId, action: "update", via: decision.via, wrote: false, task };
  }

  const url = new URL(`${resolveFubBase(opts.base)}/v1/people/${personId}`);
  url.searchParams.set("mergeTags", "true");
  let res: Response;
  try {
    res = await fubFetch(opts, url.toString(), {
      method: "PUT",
      body: JSON.stringify(updatePayload()),
    });
  } catch {
    log(`fub-source-fix: error person=${personId} put`);
    return { personId, action: "error", reason: "put", via: decision.via, wrote: false };
  }
  if (!res.ok) {
    await discard(res);
    log(`fub-source-fix: error person=${personId} put status=${res.status}`);
    return { personId, action: "error", reason: "put", via: decision.via, wrote: false };
  }
  await discard(res);
  log(`fub-source-fix: tagged person=${personId} via=${decision.via}`);
  const task = await createTaskIfMissing(personId, opts);
  return { personId, action: "update", via: decision.via, wrote: true, task };
}

/**
 * Create the handoff task for someone who already has the tag and no open copy.
 * Does not add the tag. Dry-run logs wouldCreateTask and does not POST.
 */
export async function ensureSourceFixTask(personId: string, opts: RunOptions): Promise<EnsureTaskResult> {
  const id = String(personId).trim();
  const log = opts.log ?? defaultLog;
  if (!/^\d+$/.test(id)) return { personId: id, task: "error" };
  if (!opts.apiKey?.trim()) {
    log("fub-source-fix: FUB_API_KEY is not set");
    return { personId: id, task: "error" };
  }
  let person: FubPerson | null;
  try {
    person = await fetchPerson(id, opts);
  } catch {
    log(`fub-source-fix: error person=${id} person`);
    return { personId: id, task: "error" };
  }
  if (!person) return { personId: id, task: "error" };
  if (!hasSwitchTag(person.tags)) {
    log(`fub-source-fix: task skipped person=${id} no tag`);
    return { personId: id, task: "no-tag" };
  }
  return { personId: id, task: await createTaskIfMissing(id, opts) };
}

async function fetchPerson(personId: string, opts: RunOptions): Promise<FubPerson | null> {
  const res = await fubFetch(opts, `${resolveFubBase(opts.base)}/v1/people/${personId}`);
  if (res.status === 404) {
    await discard(res);
    return null;
  }
  if (!res.ok) {
    await discard(res);
    throw new Error("person");
  }
  return (await res.json()) as FubPerson;
}

async function createTaskIfMissing(personId: string, opts: RunOptions): Promise<TaskOutcome> {
  const log = opts.log ?? defaultLog;
  let open = false;
  try {
    open = await personHasOpenTask(personId, opts);
  } catch {
    log(`fub-source-fix: task check failed person=${personId}`);
    return "error";
  }
  if (open) {
    log(`fub-source-fix: task exists person=${personId}`);
    return "exists";
  }
  const userId = await resolveAssignee(opts);
  if (!userId) {
    log(`fub-source-fix: task skipped person=${personId} no assignee`);
    return "skipped";
  }
  if (opts.dry) {
    log(`fub-source-fix: dry-run person=${personId} wouldCreateTask`);
    return "would-create";
  }
  const url = `${resolveFubBase(opts.base)}/v1/tasks`;
  let res: Response;
  try {
    res = await fubFetch(opts, url, {
      method: "POST",
      body: JSON.stringify(sourceFixTaskBody(Number(personId), userId, new Date(opts.nowMs ?? Date.now()))),
    });
  } catch {
    log(`fub-source-fix: task failed person=${personId}`);
    return "error";
  }
  if (!res.ok) {
    await discard(res);
    log(`fub-source-fix: task failed person=${personId} status=${res.status}`);
    return "error";
  }
  await discard(res);
  log(`fub-source-fix: task created person=${personId}`);
  return "created";
}

async function personHasOpenTask(personId: string, opts: RunOptions): Promise<boolean> {
  const base = resolveFubBase(opts.base);
  let offset = 0;
  for (let page = 0; page < 5; page++) {
    const url = new URL(`${base}/v1/tasks`);
    url.searchParams.set("personId", personId);
    url.searchParams.set("isCompleted", "false");
    url.searchParams.set("limit", "100");
    if (offset) url.searchParams.set("offset", String(offset));
    const res = await fubFetch(opts, url.toString());
    if (!res.ok) {
      await discard(res);
      throw new Error("tasks");
    }
    const data = (await res.json()) as { tasks?: unknown[] };
    const tasks = Array.isArray(data.tasks) ? data.tasks : [];
    if (findOpenSourceFixTask(tasks)) return true;
    if (tasks.length < 100) return false;
    offset += tasks.length;
  }
  return false;
}

async function resolveAssignee(opts: RunOptions): Promise<number | null> {
  const log = opts.log ?? defaultLog;
  const override = taskUserIdFromEnv(opts.env ?? process.env);
  if (override) return override;
  if (cachedAssignee !== undefined) return cachedAssignee;
  try {
    const url = new URL(`${resolveFubBase(opts.base)}/v1/users`);
    url.searchParams.set("email", SOURCE_FIX_ASSIGNEE_EMAIL);
    url.searchParams.set("limit", "10");
    const res = await fubFetch(opts, url.toString());
    if (!res.ok) {
      await discard(res);
      cachedAssignee = null;
      log("fub-source-fix: task assignee unresolved");
      return null;
    }
    const id = assigneeIdFromUsers(await res.json());
    cachedAssignee = id;
    if (!id) log("fub-source-fix: task assignee unresolved");
    return id;
  } catch {
    cachedAssignee = null;
    log("fub-source-fix: task assignee unresolved");
    return null;
  }
}

async function listEvents(personId: string, opts: RunOptions): Promise<FubEvent[]> {
  const log = opts.log ?? defaultLog;
  const base = resolveFubBase(opts.base);
  const events: FubEvent[] = [];
  let next: string | null = null;
  for (let page = 0; page < EVENT_PAGES; page++) {
    const url = new URL(`${base}/v1/events`);
    url.searchParams.set("personId", personId);
    url.searchParams.set("limit", "100");
    if (next) url.searchParams.set("next", next);
    const res = await fubFetch(opts, url.toString());
    if (!res.ok) {
      await discard(res);
      log(`fub-source-fix: error person=${personId} events status=${res.status}`);
      throw new Error("events");
    }
    const data = (await res.json()) as { events?: FubEvent[]; _metadata?: { next?: string | null } };
    if (Array.isArray(data.events)) events.push(...data.events);
    if (!data._metadata?.next) return events;
    next = String(data._metadata.next);
  }
  return events;
}

async function fubFetch(opts: RunOptions, url: string, init?: RequestInit): Promise<Response> {
  const allowed = resolveFubBase(opts.base);
  const parsed = new URL(url);
  if (parsed.origin !== allowed) throw new Error("refused non-FUB URL");
  const headers = fubHeaders(opts.apiKey, init?.body ? { "Content-Type": "application/json" } : undefined);
  const fetchImpl = opts.fetchImpl ?? fetch;
  const sleep = opts.sleep ?? defaultSleep;
  const log = opts.log ?? defaultLog;
  const pace = opts.paceMs ?? 0;
  if (pace > 0) await sleep(pace);

  let last: Response | null = null;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    const res = await fetchImpl(url, { method: init?.method ?? "GET", headers, body: init?.body });
    if (res.status !== 429) return res;
    last = res;
    if (attempt === MAX_RETRIES) return res;
    const wait = retryWaitMs(res.headers.get("retry-after"), attempt);
    await discard(res);
    log("fub-source-fix: 429 retrying");
    await sleep(wait);
  }
  return last ?? new Response(null, { status: 429 });
}

/**
 * How long to wait after a 429. A numeric Retry-After is seconds. An HTTP-date
 * Retry-After is an absolute time. Anything else uses exponential backoff.
 * The result is capped so one wait cannot consume a whole cron invocation.
 */
export function retryWaitMs(retryAfter: string | null, attempt: number, nowMs = Date.now()): number {
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, FUB_RETRY_CAP_MS);
    const when = Date.parse(retryAfter);
    if (Number.isFinite(when)) return Math.min(Math.max(0, when - nowMs), FUB_RETRY_CAP_MS);
  }
  return Math.min(BACKOFF_BASE_MS * 2 ** attempt, FUB_RETRY_CAP_MS);
}

function defaultLog(line: string) {
  console.log(line);
}

function defaultSleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

async function discard(res: Response) {
  try {
    await res.text();
  } catch {
    // The status was already recorded. A body we cannot read is not logged.
  }
}
