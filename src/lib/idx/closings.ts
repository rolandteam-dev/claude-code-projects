/**
 * Database property intelligence. Pulls recently SOLD and recently LISTED MLS
 * listings from the Repliers GLVAR feed and matches them, by address, against
 * the homeowner store (our mirror of Follow Up Boss contacts) — so you're told
 * when a home you have on file closes or comes on the market, even if someone
 * else is the agent. Each match carries the listing agent (the first referral
 * signal) and the matched contact.
 *
 * READ-ONLY. Pulls from the MLS and reads the local store; writes nothing.
 *
 * Valley-wide sales/listings are high-volume, so this paginates (most-recent
 * first) up to a page cap and uses a tight default window. For complete
 * coverage, check on a short cadence (a daily sweep of the last few days never
 * misses one).
 */
import { formatStreetLine, lookupMatch, type MatchContact, type MatchIndex } from "./addressMatch";
import { loadHomeownerMatchIndex } from "./homeownerMatch";
import { fetchMlsPage, mlsApiKey, MLS_MAX_PAGES, MLS_PAGE_SIZE } from "./mlsHttp";

const DEFAULT_BOARD_ID = "193";

type Contact = MatchContact;

export type IntelListing = {
  mlsNumber: string;
  address: string;
  city: string;
  zip: string;
  /** sold price for a closing, list price for a new listing */
  price: number;
  /** sold date for a closing, list date for a new listing (YYYY-MM-DD) */
  date: string;
  dom: number | null;
  listAgent: string;
  buyerAgent: string;
  /**
   * Off-market / unavailable date when the feed has one. Repliers does not
   * publish a purchase-contract date; this is the closest proxy.
   */
  contractDate?: string;
  status: "Sold" | "Active";
};

export type IntelMatch = IntelListing & { contact: Contact };

// Back-compat aliases for the /admin/closings page.
export type Closing = IntelListing & { soldPrice: number; soldDate: string };
export type ClosingMatch = Closing & { contact: Contact };

export type IntelResult<T> =
  | {
      ok: true;
      pulled: number;
      indexed: number;
      matched: T[];
      sinceDays: number;
      moreToScan: boolean;
      warnings: string[];
    }
  | { ok: false; reason: "not_configured" | "upstream_error"; detail?: string };

export type ClosingsResult = IntelResult<ClosingMatch>;
export type NewListingsResult = IntelResult<IntelMatch>;

/* eslint-disable @typescript-eslint/no-explicit-any */
const num = (...vals: any[]): number => {
  for (const v of vals) {
    if (v != null && v !== "") {
      const x = Number(v);
      if (Number.isFinite(x)) return x;
    }
  }
  return 0;
};

/**
 * Best-effort split of a sale's agents into listing side vs buyer side from the
 * varied Repliers shapes. When roles aren't labeled, the first agent is treated
 * as the listing agent (matches the old single-agent behavior). Fields and role
 * labels vary by MLS, so this fails soft to "" rather than guessing wrong.
 */
export function agentsByRole(r: any): { listing: string; buyer: string } {
  let listing = "";
  let buyer = "";
  const add = (cur: string, name: string) => (cur ? `${cur}, ${name}` : name);
  const a = r?.agents;
  if (Array.isArray(a)) {
    for (const x of a) {
      const name = String(x?.name || [x?.firstName, x?.lastName].filter(Boolean).join(" ")).trim();
      if (!name) continue;
      const role = String(x?.type ?? x?.role ?? x?.agentType ?? x?.side ?? "").toLowerCase();
      if (/buyer|coop|co-?op|selling|sell\b/.test(role) && !/list/.test(role)) buyer = add(buyer, name);
      else if (/list/.test(role)) listing = add(listing, name);
      else if (!listing) listing = name; // unlabeled → assume listing side
    }
  }
  if (!listing) listing = String(r?.listAgentName ?? r?.listingAgentName ?? r?.listAgent ?? "").trim();
  if (!buyer) buyer = String(r?.buyerAgentName ?? r?.coopAgentName ?? r?.sellingAgentName ?? "").trim();
  return { listing, buyer };
}

/** Back-compat: the listing-agent name only. */
export function agentOf(r: any): string {
  return agentsByRole(r).listing;
}

function rowToListing(r: any, mode: "sold" | "active"): IntelListing {
  const addr = r?.address ?? {};
  const addressLine = formatStreetLine(addr);
  const date =
    mode === "sold"
      ? String(r.soldDate ?? r.timestamps?.closedDate ?? r.lastStatusUpdate ?? "").slice(0, 10)
      : String(r.listDate ?? r.listingDate ?? r.updatedOn ?? "").slice(0, 10);
  const contractDate = String(r?.timestamps?.unavailableDate ?? r?.unavailableDate ?? "").slice(0, 10);
  const roles = agentsByRole(r);
  return {
    mlsNumber: String(r.mlsNumber ?? "").trim(),
    address: addressLine,
    city: String(addr.city ?? "").trim(),
    zip: String(addr.zip ?? addr.postalCode ?? addr.zipCode ?? "").trim(),
    price: mode === "sold" ? num(r.soldPrice, r.price, r?.details?.soldPrice) : num(r.listPrice, r.price),
    date,
    dom: num(r.daysOnMarket, r?.details?.daysOnMarket) || null,
    listAgent: roles.listing,
    buyerAgent: roles.buyer,
    contractDate,
    status: mode === "sold" ? "Sold" : "Active",
  };
}

async function fetchListings(
  key: string,
  mode: "sold" | "active",
  sinceTs: number,
): Promise<{ list: IntelListing[]; more: boolean; warnings: string[] }> {
  const boardId = (process.env.REPLIERS_BOARD_ID ?? DEFAULT_BOARD_ID).trim();
  const since = new Date(sinceTs).toISOString().slice(0, 10);
  const list: IntelListing[] = [];
  const warnings: string[] = [];
  let more = false;
  // listDateDesc is not an allowed Repliers sort. statusAscListDateDesc is the
  // closest allowed value and, with status=A, orders active rows by list date.
  const sortBy = mode === "sold" ? "soldDateDesc" : "statusAscListDateDesc";

  let lastPage = MLS_MAX_PAGES;
  for (let page = 1; page <= MLS_MAX_PAGES && page <= lastPage; page++) {
    const p = new URLSearchParams();
    p.set("boardId", boardId);
    p.set("type", "sale");
    p.set("resultsPerPage", String(MLS_PAGE_SIZE));
    p.set("pageNum", String(page));
    p.set(
      "fields",
      "mlsNumber,address,details,soldPrice,listPrice,price,soldDate,listDate,lastStatusUpdate,updatedOn,daysOnMarket,agents,office,listAgentName,listingAgentName,timestamps",
    );
    if (mode === "sold") {
      p.set("status", "U");
      p.set("lastStatus", "Sld");
      p.set("minSoldDate", since);
    } else {
      p.set("status", "A");
      p.set("minListDate", since);
    }
    p.set("sortBy", sortBy);

    const label = `${mode} listings page ${page}`;
    const res = await fetchMlsPage(key, p, label);
    if (!res.ok) {
      warnings.push(res.warning);
      break;
    }
    lastPage = Math.min(MLS_MAX_PAGES, res.lastPage);
    if (res.rows.length === 0) break;

    let newest = 0;
    let sawDate = false;
    for (const r of res.rows) {
      const item = rowToListing(r, mode);
      const parsed = item.date ? Date.parse(item.date) : NaN;
      if (Number.isFinite(parsed)) {
        sawDate = true;
        if (parsed > newest) newest = parsed;
      }
      // The feed may not honor minListDate; drop dated rows outside the window.
      if (item.date && Number.isFinite(parsed) && parsed < sinceTs) continue;
      list.push(item);
    }

    if (res.rows.length < MLS_PAGE_SIZE) break;
    if (sawDate && newest < sinceTs) break;
    if (page === MLS_MAX_PAGES) {
      more = true;
      warnings.push(`[mls] ${mode} listings hit the ${MLS_MAX_PAGES * MLS_PAGE_SIZE} row cap`);
    }
  }
  return { list, more, warnings };
}

function matchByAddress(list: IntelListing[], index: MatchIndex): IntelMatch[] {
  const out: IntelMatch[] = [];
  for (const item of list) {
    const contact = lookupMatch(index, item.address, item.zip, item.city);
    if (!contact) continue;
    out.push({ ...item, contact });
  }
  return out;
}

async function intel(
  mode: "sold" | "active",
  sinceDays: number,
  index?: MatchIndex,
): Promise<IntelResult<IntelMatch>> {
  const key = mlsApiKey();
  if (!key) return { ok: false, reason: "not_configured" };
  const sinceTs = Date.now() - Math.max(1, sinceDays) * 86_400_000;
  let matchIndex: MatchIndex;
  try {
    matchIndex = index ?? (await loadHomeownerMatchIndex());
  } catch (e) {
    return { ok: false, reason: "upstream_error", detail: String(e).slice(0, 300) };
  }
  let pulled: { list: IntelListing[]; more: boolean; warnings: string[] };
  try {
    pulled = await fetchListings(key, mode, sinceTs);
  } catch (e) {
    return { ok: false, reason: "upstream_error", detail: String(e).slice(0, 300) };
  }
  const matched = matchByAddress(pulled.list, matchIndex).sort((a, b) => (a.date < b.date ? 1 : -1));
  return {
    ok: true,
    pulled: pulled.list.length,
    indexed: matchIndex.indexed,
    matched,
    sinceDays,
    moreToScan: pulled.more,
    warnings: pulled.warnings,
  };
}

/** Recently SOLD homes that match a contact in the homeowner store. */
export async function databaseClosings(sinceDays = 30, index?: MatchIndex): Promise<ClosingsResult> {
  const r = await intel("sold", sinceDays, index);
  if (!r.ok) return r;
  // Add the back-compat soldPrice/soldDate aliases the page expects.
  const matched: ClosingMatch[] = r.matched.map((m) => ({ ...m, soldPrice: m.price, soldDate: m.date }));
  return { ...r, matched };
}

/** Recently LISTED homes that match a contact in the homeowner store. */
export async function databaseNewListings(sinceDays = 7, index?: MatchIndex): Promise<NewListingsResult> {
  return intel("active", sinceDays, index);
}
/* eslint-enable @typescript-eslint/no-explicit-any */
