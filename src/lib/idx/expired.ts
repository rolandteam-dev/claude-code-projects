/**
 * Expired-listing → owner matcher. Pulls recently expired, canceled, and
 * withdrawn MLS listings from the Repliers GLVAR feed and matches them, by
 * address, against every street on every homeowner — including out-of-state
 * contacts. The Las Vegas board usually has no listing outside its coverage
 * area, so those contacts match only when the feed actually has the property.
 *
 * READ-ONLY. Pulls from the MLS and reads the local store; writes nothing to the
 * CRM or the store.
 *
 * Off-market records are `status=U`. Expired / terminated / suspended use the
 * allowed lastStatus codes Exp, Ter, and Sus. Canceled and Withdrawn are not
 * valid lastStatus values (Can and Wdn are rejected), so those are queried with
 * standardStatus on their own — Repliers rejects standardStatus combined with
 * status or lastStatus. Each query is paged, newest update first, up to 3,000
 * rows, and stops once a page is entirely older than the window.
 */
import { formatStreetLine, lookupMatch, type MatchIndex } from "./addressMatch";
import { loadHomeownerMatchIndex } from "./homeownerMatch";
import { fetchMlsPage, mlsApiKey, MLS_MAX_PAGES, MLS_PAGE_SIZE } from "./mlsHttp";

export { keyOf, normStreet, splitAddr } from "./addressMatch";

const DEFAULT_BOARD_ID = "193"; // GLVAR / Las Vegas REALTORS®

/** lastStatus codes that mean "came off the market without selling". */
const LAST_STATUSES = ["Exp", "Ter", "Sus"] as const;

/**
 * Canceled and withdrawn were requested as Can / Wdn, which Repliers rejects.
 * standardStatus is the supported way to keep counting them. These queries are
 * separate from lastStatus — Repliers rejects the two vocabularies together.
 * Expired / terminated / suspended stay on lastStatus Exp, Ter, and Sus.
 */
const STANDARD_STATUSES = ["Canceled", "Withdrawn"] as const;

/** Diagnostic codes when a pull comes back empty. Sld is the anchor. */
const PROBE_LAST = ["Exp", "Ter", "Sus", "Sld"] as const;
const PROBE_STANDARD = ["Expired", "Canceled", "Withdrawn"] as const;

export type ExpiredListing = {
  mlsNumber: string;
  address: string;
  city: string;
  zip: string;
  listPrice: number;
  expiredDate: string;
  dom: number | null;
  lastStatus: string;
};

export type ExpiredMatch = ExpiredListing & {
  contact: {
    token: string;
    firstName: string;
    lastName: string;
    email: string;
    phone?: string;
    fubPersonId?: string;
  };
};

export type ExpiredResult =
  | {
      ok: true;
      pulled: number;
      indexed: number;
      matched: ExpiredMatch[];
      sinceDays: number;
      warnings: string[];
      /** Only populated when `pulled === 0`: off-market record counts per status
       * code (−1 = the feed rejected that code). */
      byStatus?: Record<string, number>;
    }
  | { ok: false; reason: "not_configured" | "upstream_error"; detail?: string };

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

function inWindow(iso: string, sinceTs: number): boolean {
  if (!iso || !sinceTs) return true;
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return true;
  return t >= sinceTs;
}

type Pulled = { listings: ExpiredListing[]; warnings: string[] };

async function pullStatus(
  key: string,
  boardId: string,
  label: string,
  apply: (p: URLSearchParams) => void,
  sinceTs: number,
  into: Map<string, ExpiredListing>,
  warnings: string[],
): Promise<void> {
  let lastPage = MLS_MAX_PAGES;
  for (let page = 1; page <= MLS_MAX_PAGES && page <= lastPage; page++) {
    const p = new URLSearchParams();
    p.set("boardId", boardId);
    p.set("type", "sale");
    apply(p);
    p.set("resultsPerPage", String(MLS_PAGE_SIZE));
    p.set("pageNum", String(page));
    p.set("sortBy", "updatedOnDesc");
    p.set(
      "fields",
      "mlsNumber,address,details,listPrice,listDate,expiryDate,unavailableDate,updatedOn,lastStatusUpdate,lastStatus,standardStatus,daysOnMarket",
    );
    const pageLabel = `${label} page ${page}`;
    const res = await fetchMlsPage(key, p, pageLabel);
    if (!res.ok) {
      warnings.push(res.warning);
      break;
    }
    lastPage = Math.min(MLS_MAX_PAGES, res.lastPage);
    if (res.rows.length === 0) break;

    let newest = 0;
    let sawDate = false;
    for (const r of res.rows) {
      const addr = (r as any)?.address ?? {};
      const addressLine = formatStreetLine(addr);
      const zip = String(addr.zip ?? addr.postalCode ?? addr.zipCode ?? "").trim();
      const expiredDate = String(
        (r as any).expiryDate ?? (r as any).unavailableDate ?? (r as any).lastStatusUpdate ?? (r as any).updatedOn ?? "",
      ).slice(0, 10);
      const parsed = Date.parse(expiredDate);
      if (expiredDate && Number.isFinite(parsed)) {
        sawDate = true;
        if (parsed > newest) newest = parsed;
      }
      if (!inWindow(expiredDate, sinceTs)) continue;
      const mls = String((r as any).mlsNumber ?? "").trim();
      if (!mls || into.has(mls)) continue;
      into.set(mls, {
        mlsNumber: mls,
        address: addressLine,
        city: String(addr.city ?? "").trim(),
        zip,
        listPrice: num((r as any).listPrice, (r as any).price, (r as any)?.details?.listPrice),
        expiredDate,
        dom: num((r as any).daysOnMarket, (r as any)?.details?.daysOnMarket) || null,
        lastStatus: String((r as any).standardStatus ?? (r as any).lastStatus ?? label),
      });
    }

    if (res.rows.length < MLS_PAGE_SIZE) break;
    if (sawDate && newest < sinceTs) break;
    if (page === MLS_MAX_PAGES) {
      warnings.push(`[mls] ${label} hit the ${MLS_MAX_PAGES * MLS_PAGE_SIZE} row cap`);
    }
  }
}

async function fetchExpired(key: string, sinceTs: number): Promise<Pulled> {
  const boardId = (process.env.REPLIERS_BOARD_ID ?? DEFAULT_BOARD_ID).trim();
  const byMls = new Map<string, ExpiredListing>();
  const warnings: string[] = [];

  for (const st of LAST_STATUSES) {
    await pullStatus(
      key,
      boardId,
      `expired lastStatus=${st}`,
      (p) => {
        p.set("status", "U");
        p.set("lastStatus", st);
      },
      sinceTs,
      byMls,
      warnings,
    );
  }
  for (const st of STANDARD_STATUSES) {
    await pullStatus(
      key,
      boardId,
      `expired standardStatus=${st}`,
      (p) => {
        p.set("standardStatus", st);
      },
      sinceTs,
      byMls,
      warnings,
    );
  }
  return { listings: [...byMls.values()], warnings };
}

async function probeOne(
  key: string,
  boardId: string,
  label: string,
  apply: (p: URLSearchParams) => void,
): Promise<number> {
  const p = new URLSearchParams();
  p.set("boardId", boardId);
  p.set("type", "sale");
  apply(p);
  p.set("resultsPerPage", "1");
  p.set("fields", "mlsNumber");
  const res = await fetchMlsPage(key, p, `expired probe ${label}`);
  if (!res.ok) return -1;
  return res.count;
}

async function probeOffMarketStatuses(key: string): Promise<Record<string, number>> {
  const boardId = (process.env.REPLIERS_BOARD_ID ?? DEFAULT_BOARD_ID).trim();
  const out: Record<string, number> = {};
  for (const st of PROBE_LAST) {
    try {
      out[st] = await probeOne(key, boardId, st, (p) => {
        p.set("status", "U");
        p.set("lastStatus", st);
      });
    } catch {
      out[st] = -1;
    }
  }
  for (const st of PROBE_STANDARD) {
    try {
      out[`standard:${st}`] = await probeOne(key, boardId, `standard:${st}`, (p) => {
        p.set("standardStatus", st);
      });
    } catch {
      out[`standard:${st}`] = -1;
    }
  }
  return out;
}

/**
 * Pull expired / canceled / withdrawn listings from the last `sinceDays` and
 * match them to homeowner records by address.
 */
export async function expiredMatches(sinceDays = 90, index?: MatchIndex): Promise<ExpiredResult> {
  const key = mlsApiKey();
  if (!key) return { ok: false, reason: "not_configured" };

  const sinceTs = Date.now() - Math.max(1, sinceDays) * 86_400_000;
  let matchIndex: MatchIndex;
  try {
    matchIndex = index ?? (await loadHomeownerMatchIndex());
  } catch (e) {
    return { ok: false, reason: "upstream_error", detail: String(e).slice(0, 300) };
  }

  let pulled: Pulled;
  try {
    pulled = await fetchExpired(key, sinceTs);
  } catch (e) {
    return { ok: false, reason: "upstream_error", detail: String(e).slice(0, 300) };
  }

  const matched: ExpiredMatch[] = [];
  for (const listing of pulled.listings) {
    const contact = lookupMatch(matchIndex, listing.address, listing.zip, listing.city);
    if (!contact) continue;
    matched.push({ ...listing, contact });
  }
  matched.sort((a, b) => (a.expiredDate < b.expiredDate ? 1 : -1));

  let byStatus: Record<string, number> | undefined;
  if (pulled.listings.length === 0) {
    try {
      byStatus = await probeOffMarketStatuses(key);
    } catch {
      /* diagnostic is best-effort */
    }
  }

  return {
    ok: true,
    pulled: pulled.listings.length,
    indexed: matchIndex.indexed,
    matched,
    sinceDays,
    warnings: pulled.warnings,
    byStatus,
  };
}
/* eslint-enable @typescript-eslint/no-explicit-any */
