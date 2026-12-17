/**
 * Fello seller inquiries for the High intent section.
 *
 * Fello (hifello.com) writes Home Value, CMA, and Cash Offer leads into Follow
 * Up Boss. Those never touch our pages, so homeowner_intent_events stayed empty
 * and High intent listed nobody. This module reads them.
 *
 * Lookback. The repo has no fixture for Fello's own "Highest Intent" block
 * (it showed on days from Nov 14 through Dec 10, last with 2 new). The morning
 * email therefore treats a Fello event as new only when it happened at or after
 * the start of the previous Pacific calendar day — a 5:30 AM report includes
 * all of yesterday — and report_seen has not already sent that event. Older
 * Fello events inside the report window (REPORTS_WINDOW_DAYS, default 45) are
 * pulled and stored so they add to the decaying score, but they do not put
 * someone on the list by themselves. A missed morning is not backfilled.
 * The admin page (dedupe off) lists Fello events inside the selected window.
 *
 * Dedupe key is `fello:<Follow Up Boss event id>`, not the Pacific-day key our
 * own forms use. The same event is never counted twice. A dry run only GETs
 * Follow Up Boss and does not write intent rows.
 *
 * A lead with no homeowner row is listed from the Follow Up Boss name and
 * address. This does not insert a homeowner, so it does not start value email.
 * Contacts tagged Bounced, Unsubscribed, Complained, or Do Not Email
 * (FUB_SUPPRESS_TAGS), or whose email status says bounced, are left out.
 * A homeowner with subscribed === false is left out too.
 */
import { FUB_BASE, fubHeaders, pickAddress } from "@/lib/homeowners/fubMap";
import type { IntentAction } from "@/lib/homeowners/intent";
import { recordHomeownerIntent, type IntentDraft } from "@/lib/homeowners/intentLog";
import { pacificDay, homeownerStore, type HomeownerIdentity } from "@/lib/homeowners/store";

export type FelloPullStats = {
  pulled: number;
  matched: number;
  inserted: number;
};

export type FelloHit = {
  dedupeKey: string;
  action: IntentAction;
  channel: "fello";
  occurredAt: string;
  assignedAgent: string;
  who: HomeownerIdentity;
};

export type FelloPullResult = {
  stats: FelloPullStats;
  hits: FelloHit[];
  suppressedPersonIds: string[];
  suppressedEmails: string[];
};

const DAY_MS = 86_400_000;
const DEFAULT_SUPPRESS = ["Bounced", "Unsubscribed", "Complained", "Do Not Email"];

export function emptyFelloStats(): FelloPullStats {
  return { pulled: 0, matched: 0, inserted: 0 };
}

export function emptyFelloPull(): FelloPullResult {
  return { stats: emptyFelloStats(), hits: [], suppressedPersonIds: [], suppressedEmails: [] };
}

export function isFelloIntentHit(hit: { channel?: string; dedupeKey?: string }): boolean {
  return hit.channel === "fello" || (hit.dedupeKey ?? "").startsWith("fello:");
}

/** Source "Fello" and "Fello Connect" / "Fello Widget" style labels. */
export function isFelloSource(source: string | null | undefined): boolean {
  const text = (source ?? "").trim().toLowerCase();
  return text === "fello" || text.startsWith("fello ");
}

/** Seller Inquiry, including seller_inquiry and Seller-Inquiry. */
export function isSellerInquiryType(type: string | null | undefined): boolean {
  const text = (type ?? "")
    .trim()
    .toLowerCase()
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ");
  return text === "seller inquiry";
}

/**
 * Cash offer beats CMA, and CMA beats home value, when one note mentions two.
 * "Fello Seller Lead" is Fello's Sell My Home / cash-offer tag.
 */
export function felloActionFromText(text: string): IntentAction | null {
  const s = text.toLowerCase();
  if (/\bcash\s*offers?\b/.test(s)) return "cash_offer";
  if (/\bfello seller lead\b/.test(s)) return "cash_offer";
  if (/\bcma\b/.test(s) || /comparative market analysis/.test(s)) return "requested_cma";
  if (/home\s*values?\b/.test(s) || /home\s*valuation/.test(s)) return "home_value_request";
  return null;
}

export function felloDedupeKey(eventId: string): string {
  return `fello:${eventId.trim()}`;
}

export function felloSuppressTagNames(raw: string | undefined = process.env.FUB_SUPPRESS_TAGS): string[] {
  const text = (raw ?? "").trim();
  if (!text) return DEFAULT_SUPPRESS;
  const names = text
    .split(",")
    .map((tag) => tag.trim())
    .filter(Boolean);
  return names.length ? names : DEFAULT_SUPPRESS;
}

type Taggable = {
  tags?: unknown;
  emails?: Array<{ value?: string; status?: string | null }>;
};

/** True when Follow Up Boss tags or the email status say not to mail them. */
export function felloContactSuppressed(person: Taggable | null | undefined, tagNames = felloSuppressTagNames()): boolean {
  const tags = Array.isArray(person?.tags) ? person.tags : [];
  const have = new Set(
    tags
      .map((tag) => String(tag).trim().toLowerCase())
      .filter(Boolean),
  );
  if (tagNames.some((tag) => have.has(tag.trim().toLowerCase()))) return true;
  const emails = Array.isArray(person?.emails) ? person.emails : [];
  return emails.some((email) => /bounce|invalid|complain|spam|unsub/i.test(String(email?.status ?? "")));
}

/** Start of the previous Pacific calendar day. */
export function felloNewSince(now: Date): Date {
  return pacificStart(previousPacificDay(pacificDay(now)));
}

function previousPacificDay(day: string): string {
  const [y, m, d] = day.split("-").map(Number);
  const utc = new Date(Date.UTC(y, m - 1, d));
  utc.setUTCDate(utc.getUTCDate() - 1);
  const month = String(utc.getUTCMonth() + 1).padStart(2, "0");
  const date = String(utc.getUTCDate()).padStart(2, "0");
  return `${utc.getUTCFullYear()}-${month}-${date}`;
}

function pacificHour(date: Date): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles",
    hour: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const hour = Number(parts.find((part) => part.type === "hour")?.value);
  if (!Number.isFinite(hour) || hour === 24) return 0;
  return hour;
}

function pacificStart(day: string): Date {
  const [y, m, d] = day.split("-").map(Number);
  for (const utcHour of [8, 7]) {
    const candidate = new Date(Date.UTC(y, m - 1, d, utcHour, 0, 0));
    if (pacificDay(candidate) === day && pacificHour(candidate) === 0) return candidate;
  }
  return new Date(Date.UTC(y, m - 1, d, 8, 0, 0));
}

type FubEventRow = {
  id?: number | string;
  personId?: number | string;
  source?: string | null;
  type?: string | null;
  message?: string | null;
  description?: string | null;
  created?: string | null;
  property?: unknown;
};

type FubPerson = {
  id?: number | string;
  firstName?: string | null;
  lastName?: string | null;
  source?: string | null;
  emails?: Array<{ value?: string; status?: string | null }>;
  phones?: Array<{ value?: string | null }>;
  addresses?: unknown;
  tags?: unknown;
  assignedTo?: unknown;
};

type FetchLike = (url: string, init?: { method?: string; headers?: Record<string, string> }) => Promise<{
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
  text?: () => Promise<string>;
}>;

export type FelloPullOpts = {
  now: Date;
  lookbackDays: number;
  dryRun: boolean;
  apiKey?: string;
  fetchImpl?: FetchLike;
  matchHomeowner?: (keys: { email?: string; fubPersonId?: string }) => Promise<HomeownerIdentity | null>;
  record?: (draft: IntentDraft) => Promise<boolean>;
  budgetMs?: number;
  maxEventPages?: number;
};

function text(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

function emailOf(person: FubPerson | undefined): string {
  const value = person?.emails?.[0]?.value;
  return text(value);
}

function phoneOf(person: FubPerson | undefined): string {
  return text(person?.phones?.[0]?.value);
}

function assignedName(person: FubPerson | undefined): string {
  return typeof person?.assignedTo === "string" ? person.assignedTo.trim() : "";
}

function propertyOf(event: FubEventRow): { street: string; city: string; state: string; zip: string } {
  const raw = Array.isArray(event.property) ? event.property[0] : event.property;
  if (!raw || typeof raw !== "object") return { street: "", city: "", state: "", zip: "" };
  const row = raw as Record<string, unknown>;
  return {
    street: text(row.street),
    city: text(row.city),
    state: text(row.state),
    zip: text(row.code ?? row.zip),
  };
}

function tagsText(person: FubPerson | undefined): string {
  return Array.isArray(person?.tags) ? person.tags.map((tag) => String(tag)).join(" ") : "";
}

function actionFor(event: FubEventRow, person: FubPerson | undefined): IntentAction | null {
  const message = `${event.message ?? ""}\n${event.description ?? ""}`;
  return felloActionFromText(message) ?? felloActionFromText(tagsText(person));
}

function eventIsFello(event: FubEventRow, person: FubPerson | undefined): boolean {
  const source = text(event.source);
  if (source) return isFelloSource(source);
  return isFelloSource(person?.source);
}

function identityFrom(
  person: FubPerson,
  event: FubEventRow,
  homeowner: HomeownerIdentity | null,
): HomeownerIdentity {
  const addr = pickAddress(person);
  const prop = propertyOf(event);
  const personId = text(person.id) || text(event.personId);
  const base = homeowner ?? {
    token: "",
    firstName: "",
    lastName: "",
    email: "",
    phone: "",
    address: "",
    city: "",
    state: "",
    zip: "",
    fubPersonId: personId,
    subscribed: true,
    views: [],
  };
  return {
    token: base.token || "",
    firstName: base.firstName || text(person.firstName),
    lastName: base.lastName || text(person.lastName),
    email: base.email || emailOf(person),
    phone: base.phone || phoneOf(person),
    address: base.address || addr?.street || prop.street,
    city: base.city || addr?.city || prop.city,
    state: base.state || addr?.state || prop.state,
    zip: base.zip || addr?.zip || prop.zip,
    fubPersonId: base.fubPersonId || personId,
    subscribed: base.subscribed,
    views: base.views ?? [],
  };
}

async function discard(res: { text?: () => Promise<string> }): Promise<void> {
  try {
    await res.text?.();
  } catch {
    // The status is what we log.
  }
}

async function defaultMatch(keys: { email?: string; fubPersonId?: string }): Promise<HomeownerIdentity | null> {
  try {
    return await homeownerStore().matchHomeowner(keys);
  } catch {
    return null;
  }
}

function logStats(stats: FelloPullStats): void {
  console.log(`[daily-reports] fello pulled=${stats.pulled} matched=${stats.matched} inserted=${stats.inserted}`);
}

/**
 * Read Fello Seller Inquiry events inside the lookback and map them onto
 * high-intent hits. Writes intent rows only when `dryRun` is false.
 */
export async function pullFelloSellerIntent(opts: FelloPullOpts): Promise<FelloPullResult> {
  const key = (opts.apiKey !== undefined ? opts.apiKey : (process.env.FUB_API_KEY ?? "")).trim();
  if (!key) {
    const empty = emptyFelloPull();
    logStats(empty.stats);
    return empty;
  }

  const fetchImpl = opts.fetchImpl ?? (fetch as unknown as FetchLike);
  const matchHomeowner = opts.matchHomeowner ?? defaultMatch;
  const record = opts.record ?? ((draft: IntentDraft) => recordHomeownerIntent(draft));
  const budgetMs = opts.budgetMs ?? 12_000;
  const maxPages = opts.maxEventPages ?? 25;
  const started = Date.now();
  const lookbackMs = opts.now.getTime() - Math.max(1, opts.lookbackDays) * DAY_MS;
  const headers = fubHeaders(key);

  const byId = new Map<string, FubEventRow>();
  let next = "";
  try {
    for (let page = 0; page < maxPages && Date.now() - started < budgetMs; page++) {
      const url = new URL(`${FUB_BASE}/v1/events`);
      url.searchParams.set("type", "Seller Inquiry");
      url.searchParams.set("limit", "100");
      url.searchParams.set("updatedAfter", new Date(lookbackMs).toISOString());
      if (next) url.searchParams.set("next", next);
      const res = await fetchImpl(url.toString(), { method: "GET", headers });
      if (!res.ok) {
        await discard(res);
        console.error(`[daily-reports] fello events status=${res.status}`);
        break;
      }
      const data = (await res.json()) as { events?: FubEventRow[]; _metadata?: { next?: string | null } };
      const batch = Array.isArray(data.events) ? data.events : [];
      let pageAllOld = batch.length > 0;
      for (const event of batch) {
        if (!isSellerInquiryType(event.type)) continue;
        const created = Date.parse(event.created ?? "");
        if (!Number.isFinite(created)) {
          pageAllOld = false;
          continue;
        }
        if (created < lookbackMs) continue;
        pageAllOld = false;
        const id = text(event.id);
        if (!id || byId.has(id)) continue;
        const source = text(event.source);
        if (source && !isFelloSource(source)) continue;
        byId.set(id, event);
      }
      const metaNext = text(data._metadata?.next);
      if (!metaNext || pageAllOld) break;
      next = metaNext;
    }
  } catch (error) {
    console.error(`[daily-reports] fello events failed ${error instanceof Error ? error.message : String(error)}`);
  }

  const ids = [...new Set([...byId.values()].map((event) => text(event.personId)).filter(Boolean))];
  const peopleById = new Map<string, FubPerson>();
  try {
    for (let i = 0; i < ids.length && Date.now() - started < budgetMs; i += 50) {
      const chunk = ids.slice(i, i + 50);
      const url = new URL(`${FUB_BASE}/v1/people`);
      url.searchParams.set("id", chunk.join(","));
      url.searchParams.set("limit", "100");
      url.searchParams.set("fields", "id,firstName,lastName,emails,phones,addresses,tags,source,assignedTo");
      const res = await fetchImpl(url.toString(), { method: "GET", headers });
      if (!res.ok) {
        await discard(res);
        console.error(`[daily-reports] fello people status=${res.status}`);
        break;
      }
      const data = (await res.json()) as { people?: FubPerson[] };
      for (const person of data.people ?? []) {
        const id = text(person.id);
        if (id) peopleById.set(id, person);
      }
    }
  } catch (error) {
    console.error(`[daily-reports] fello people failed ${error instanceof Error ? error.message : String(error)}`);
  }

  const stats = emptyFelloStats();
  const hits: FelloHit[] = [];
  const suppressedPersonIds: string[] = [];
  const suppressedEmails: string[] = [];

  for (const event of byId.values()) {
    const personId = text(event.personId);
    const person = peopleById.get(personId);
    if (!eventIsFello(event, person)) continue;
    stats.pulled += 1;
    if (!person) continue;
    const email = emailOf(person);
    if (felloContactSuppressed(person)) {
      if (personId) suppressedPersonIds.push(personId);
      if (email) suppressedEmails.push(email);
      continue;
    }
    let homeowner: HomeownerIdentity | null = null;
    try {
      homeowner = await matchHomeowner({ email, fubPersonId: personId });
    } catch {
      homeowner = null;
    }
    if (homeowner && homeowner.subscribed === false) {
      if (personId) suppressedPersonIds.push(personId);
      if (email) suppressedEmails.push(email);
      continue;
    }
    const action = actionFor(event, person);
    if (!action) continue;
    const who = identityFrom(person, event, homeowner);
    if (!who.fubPersonId && !who.email && !who.firstName) continue;
    const occurredAt = new Date(Date.parse(event.created ?? "")).toISOString();
    const dedupeKey = felloDedupeKey(text(event.id));
    const hit: FelloHit = {
      dedupeKey,
      action,
      channel: "fello",
      occurredAt,
      assignedAgent: assignedName(person),
      who,
    };
    stats.matched += 1;
    if (!opts.dryRun) {
      try {
        const wrote = await record({
          action,
          channel: "fello",
          dedupeKey,
          occurredAt,
          token: who.token,
          email: who.email,
          phone: who.phone,
          fubPersonId: who.fubPersonId,
          firstName: who.firstName,
          lastName: who.lastName,
          address: who.address,
          city: who.city,
          state: who.state,
          zip: who.zip,
          assignedAgent: hit.assignedAgent,
        });
        if (wrote) stats.inserted += 1;
      } catch (error) {
        console.error(`[daily-reports] fello insert failed ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    hits.push(hit);
  }

  logStats(stats);
  return { stats, hits, suppressedPersonIds, suppressedEmails };
}
