/**
 * Follow Up Boss reads and gated writes for HomeAlerts.
 *
 * Reads use the GET-only client. Event writes go through fubExchange, which
 * refuses POST unless ENGINE_FUB_WRITES_ENABLED is exactly "true". Events never
 * set assignedUserId or pond fields, so lead routing stays untouched.
 */
import { toFubProperty } from "@/lib/buyer/fubProperty";
import { createFubReadClient, type FubReadClient } from "@/lib/engine/fubRead";
import { fubApiOrigin, fubExchange } from "@/lib/engine/fubExchange";
import type { Listing } from "@/lib/idx/types";
import { lookupFubUser } from "@/lib/homeowners/agentAlert";
import { buyerTagRule } from "@/lib/engine/eligibility";
import type { AssignedAgent } from "./sender";

export type RuusterPerson = {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  tags: string[];
  stage: string;
  assignedUserId?: number;
  assignedPondId?: number;
  price?: number;
  cities: string[];
  custom: Record<string, unknown>;
};

function stageOf(raw: Record<string, unknown>): string {
  if (typeof raw.stage === "string") return raw.stage;
  if (raw.stage && typeof raw.stage === "object" && typeof (raw.stage as { name?: unknown }).name === "string") {
    return (raw.stage as { name: string }).name;
  }
  return "";
}

function positiveId(value: unknown): number | undefined {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  if (!Number.isInteger(n) || n <= 0) return undefined;
  return n;
}

function firstEmail(raw: Record<string, unknown>): string {
  if (Array.isArray(raw.emails)) {
    for (const item of raw.emails) {
      if (item && typeof item === "object" && typeof (item as { value?: unknown }).value === "string") {
        return (item as { value: string }).value;
      }
    }
  }
  return typeof raw.email === "string" ? raw.email : "";
}

function citiesOf(raw: Record<string, unknown>): string[] {
  const out: string[] = [];
  if (Array.isArray(raw.addresses)) {
    for (const item of raw.addresses) {
      if (item && typeof item === "object" && typeof (item as { city?: unknown }).city === "string") {
        const city = (item as { city: string }).city.trim();
        if (city) out.push(city);
      }
    }
  }
  return out;
}

export function personFromFub(raw: unknown): RuusterPerson | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const email = firstEmail(record).trim();
  if (!email) return null;
  const custom: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (key.startsWith("custom")) custom[key] = value;
  }
  return {
    id: record.id != null ? String(record.id) : "",
    email,
    firstName: typeof record.firstName === "string" ? record.firstName : "",
    lastName: typeof record.lastName === "string" ? record.lastName : "",
    tags: Array.isArray(record.tags) ? record.tags.map((tag) => String(tag)) : [],
    stage: stageOf(record),
    assignedUserId: positiveId(record.assignedUserId),
    assignedPondId: positiveId(record.assignedPondId) ?? positiveId(record.pondId),
    price: typeof record.price === "number" ? record.price : undefined,
    cities: citiesOf(record),
    custom,
  };
}

const BUYER_PEOPLE_FIELDS =
  "id,firstName,lastName,emails,tags,stage,assignedUserId,assignedPondId,price,addresses,customFields";

export type BuyerPeopleScan = {
  people: RuusterPerson[];
  pages: number;
  scanned: number;
  complete: boolean;
  error?: string;
};

/**
 * Follow Up Boss returns `_metadata.next` as an opaque cursor and
 * `_metadata.nextLink` as the full next-page URL. Using the cursor as a path
 * 404s. Prefer nextLink. If only the cursor is present, keep the current
 * limit, fields, and tag filter and add `next`.
 */
export function nextBuyerPeoplePath(currentPath: string, metadata: unknown): string {
  if (!metadata || typeof metadata !== "object") return "";
  const meta = metadata as { next?: unknown; nextLink?: unknown };
  const nextLink = typeof meta.nextLink === "string" ? meta.nextLink.trim() : "";
  if (nextLink) return nextLink;
  const next = typeof meta.next === "string" ? meta.next.trim() : "";
  if (!next) return "";
  if (/^https?:\/\//i.test(next) || next.startsWith("/")) return next;
  const url = currentPath.startsWith("http://") || currentPath.startsWith("https://")
    ? new URL(currentPath)
    : new URL(currentPath, "https://api.followupboss.com");
  url.searchParams.set("next", next);
  return `${url.pathname}${url.search}`;
}

/** First Follow Up Boss page for the daily send. Tag mode asks FUB for buyers only. */
export function buyerPeopleListPath(
  env: NodeJS.ProcessEnv = process.env,
  opts: { fields?: boolean } = {},
): string {
  const params = new URLSearchParams();
  params.set("limit", "100");
  if (opts.fields !== false) params.set("fields", BUYER_PEOPLE_FIELDS);
  const rule = buyerTagRule(env);
  if (rule.mode === "tags" && rule.tags.length) params.set("tags", rule.tags.join(","));
  return `/v1/people?${params.toString()}`;
}

export async function scanBuyerPeople(
  client: FubReadClient,
  opts: {
    maxPages?: number;
    env?: NodeJS.ProcessEnv;
    onPage?: (people: RuusterPerson[]) => Promise<boolean | void> | boolean | void;
  } = {},
): Promise<BuyerPeopleScan> {
  const env = opts.env ?? process.env;
  const people: RuusterPerson[] = [];
  let path = buyerPeopleListPath(env);
  const seen = new Set<string>();
  const maxPages = opts.maxPages ?? 2000;
  let pages = 0;
  let scanned = 0;
  for (let page = 0; page < maxPages; page++) {
    if (seen.has(path)) {
      return { people, pages, scanned, complete: false, error: "repeated-page" };
    }
    seen.add(path);
    let res;
    try {
      res = await client.getJson(path);
    } catch {
      return { people, pages, scanned, complete: false, error: "read-failed" };
    }
    if (!res.ok && pages === 0 && path.includes("fields=")) {
      path = buyerPeopleListPath(env, { fields: false });
      page -= 1;
      continue;
    }
    if (!res.ok) {
      return { people, pages, scanned, complete: false, error: res.reason || `fub_${res.status}` };
    }
    pages += 1;
    const body = res.body && typeof res.body === "object" ? (res.body as Record<string, unknown>) : {};
    const batch = Array.isArray(body.people) ? body.people : [];
    scanned += batch.length;
    const parsed: RuusterPerson[] = [];
    for (const raw of batch) {
      const person = personFromFub(raw);
      if (person) {
        people.push(person);
        parsed.push(person);
      }
    }
    if (opts.onPage) {
      const keepGoing = await opts.onPage(parsed);
      if (keepGoing === false) return { people, pages, scanned, complete: true };
    }
    const next = nextBuyerPeoplePath(path, body._metadata);
    if (!next) return { people, pages, scanned, complete: true };
    path = next;
  }
  return { people, pages, scanned, complete: false, error: "page-cap" };
}

export async function readBuyerPeople(
  client: FubReadClient,
  opts: { maxPages?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<RuusterPerson[]> {
  const scan = await scanBuyerPeople(client, opts);
  return scan.people;
}

export async function resolveAssignedAgent(
  person: Pick<RuusterPerson, "assignedUserId" | "assignedPondId">,
  env: NodeJS.ProcessEnv = process.env,
  lookup: typeof lookupFubUser = lookupFubUser,
): Promise<AssignedAgent | null> {
  if (person.assignedPondId) return { name: "", email: "", inPond: true };
  if (!person.assignedUserId) return null;
  const user = await lookup(person.assignedUserId, env);
  if (!user) return null;
  return { name: user.name, email: user.email, inPond: false };
}

export async function logFubEvent(args: {
  email: string;
  type: "Viewed Property" | "Seller Inquiry" | "Visited Website";
  message: string;
  listing?: Listing;
  listingUrl?: string;
  env?: NodeJS.ProcessEnv;
  apiKey?: string;
  fetchImpl?: typeof fetch;
}): Promise<{ ok: boolean; reason?: string }> {
  const env = args.env ?? process.env;
  const apiKey = (args.apiKey ?? env.FUB_API_KEY ?? "").trim();
  const body: Record<string, unknown> = {
    source: "HomeAlerts",
    system: "The Roland Team Website",
    type: args.type,
    message: args.message,
    person: { emails: [{ value: args.email }] },
  };
  if (args.listing && args.listingUrl) body.property = toFubProperty(args.listing, args.listingUrl);
  const result = await fubExchange({
    method: "POST",
    url: `${fubApiOrigin()}/v1/events`,
    apiKey,
    body,
    env,
    fetchImpl: args.fetchImpl,
  });
  return result.ok ? { ok: true } : { ok: false, reason: result.reason };
}

export function readClientFromEnv(env: NodeJS.ProcessEnv = process.env, fetchImpl?: typeof fetch): FubReadClient | null {
  const apiKey = (env.FUB_API_KEY ?? "").trim();
  if (!apiKey) return null;
  return createFubReadClient({ apiKey, fetchImpl, env });
}
