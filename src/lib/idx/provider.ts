/**
 * Provider abstraction. The app calls getListings()/getListing() and never
 * knows which backend answers. Select the backend with the IDX_PROVIDER env
 * var; when it's unset the provider auto-detects: if REPLIERS_API_KEY is
 * present we go live against the Repliers GLVAR feed, otherwise we fall back
 * to the empty local provider (so nothing fake is ever shown).
 *
 *   IDX_PROVIDER=repliers -> live GLVAR MLS via Repliers (board 193)
 *   IDX_PROVIDER=reso     -> RESO Web API (requires RESO_API_BASE + RESO_TOKEN)
 *   IDX_PROVIDER=mock      -> empty local provider (dev only, no live feed)
 */
import type { Listing, ListingFilters, ListingResult } from "./types";
import type { ListingLookup } from "./listingLookup";
import { mockProvider } from "./mock";
import { resoProvider } from "./reso";
import { lookupRepliersListing, repliersProvider } from "./repliers";
import { isRepliersBlocked, isRepliersThrottle } from "./repliersErrors";

export interface ListingProvider {
  getListings(filters?: ListingFilters): Promise<ListingResult>;
  getListing(id: string): Promise<Listing | null>;
}

function selectProvider(): ListingProvider {
  const explicit = process.env.IDX_PROVIDER?.toLowerCase();
  const keyed = Boolean(process.env.REPLIERS_API_KEY || process.env.REPLIERS_BACKGROUND_API_KEY);
  const choice = explicit || (keyed ? "repliers" : "mock");
  switch (choice) {
    case "repliers":
      return repliersProvider;
    case "reso":
      return resoProvider;
    case "mock":
    default:
      return mockProvider;
  }
}

const provider = selectProvider();

const EMPTY: ListingResult = { listings: [], total: 0, isSampleData: false, error: true };

function rethrowFirewall(err: unknown): void {
  if (isRepliersThrottle(err) || isRepliersBlocked(err)) throw err;
}

/**
 * Never let an upstream feed hiccup crash a page. On error we log server-side
 * and return a safe empty result so the UI can show a clean "no results / try
 * again" state instead of a 500. 429/403 are rethrown so routes can pass the
 * firewall status through instead of serving an empty 200.
 */
export async function getListings(filters?: ListingFilters): Promise<ListingResult> {
  try {
    return await provider.getListings(filters);
  } catch (err) {
    rethrowFirewall(err);
    console.error("[idx] getListings failed:", err instanceof Error ? err.message : err);
    return EMPTY;
  }
}

export async function getListing(id: string): Promise<Listing | null> {
  const lookup = await lookupListing(id);
  return lookup.status === "ok" ? lookup.listing : null;
}

export async function lookupListing(id: string): Promise<ListingLookup> {
  try {
    if (provider === repliersProvider) return await lookupRepliersListing(id);
    const listing = await provider.getListing(id);
    return listing ? { status: "ok", listing } : { status: "missing" };
  } catch (err) {
    rethrowFirewall(err);
    console.error("[idx] getListing failed:", err instanceof Error ? err.message : err);
    return { status: "missing" };
  }
}
