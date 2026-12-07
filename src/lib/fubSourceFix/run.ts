/**
 * Follow Up Boss reads and the one write that retags an AgentLoft lead as YouTube.
 * Callers pass `dry: true` to log the person id and skip the PUT. Nothing here
 * logs a name, email, phone, or page URL.
 */
import { FUB_BASE, fubHeaders } from "@/lib/homeowners/fubMap";
import {
  RECENT_WINDOW_MS,
  decideSourceFix,
  shouldInspectEvents,
  updatePayload,
  type FubEvent,
} from "./match";

export type FixResult = {
  personId: string;
  action: "update" | "skip" | "error";
  reason?: "already-youtube" | "not-agentloft" | "no-signal" | "missing" | "events" | "put" | "person" | "not-configured" | "bad-id";
  via?: "utm" | "referrer";
  wrote: boolean;
};

export type FixSummary = {
  dryRun: boolean;
  scanned: number;
  checked: number;
  updated: number;
  wouldUpdate: number;
  noSignal: number;
  alreadyYouTube: number;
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
};

type FubPerson = {
  id?: number | string;
  source?: string | null;
  created?: string | null;
  tags?: unknown;
};

const EVENT_PAGES = 20;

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
  if (!shouldInspectEvents(person.source)) {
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
    log(`fub-source-fix: dry-run person=${personId} would set source YouTube via=${decision.via}`);
    return { personId, action: "update", via: decision.via, wrote: false };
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
  log(`fub-source-fix: updated person=${personId} set source YouTube via=${decision.via}`);
  return { personId, action: "update", via: decision.via, wrote: true };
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
  return fetchImpl(url, { method: init?.method ?? "GET", headers, body: init?.body });
}

function defaultLog(line: string) {
  console.log(line);
}

async function discard(res: Response) {
  try {
    await res.text();
  } catch {
    // The status was already recorded. A body we cannot read is not logged.
  }
}
