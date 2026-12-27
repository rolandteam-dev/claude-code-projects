/**
 * Pick 3–4 active listings for a Ruuster email.
 *
 * New listings and recent price drops rank first. The search uses the existing
 * IDX provider. Tests inject getListings so nothing hits Repliers.
 */
import { getCommunity, matchCommunitySlug } from "@/content/communities";
import { getListings as defaultGetListings } from "@/lib/idx/provider";
import type { Listing, ListingFilters, ListingResult } from "@/lib/idx/types";
import { listingUrl } from "./brand";
import type { SearchCriteria } from "./criteria";

export const NEW_LISTING_DAYS = 14;
export const MIN_LISTINGS = 3;
export const MAX_LISTINGS = 4;

export type ListingBadge = { kind: "new"; label: "New Listing" } | { kind: "drop"; label: string; amount: number };

export type PickedListing = {
  listing: Listing;
  badge: ListingBadge | null;
  url: string;
  /** Card location: mapped community display name (with city when needed), otherwise city only. */
  neighborhood: string;
};

function samePlace(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/**
 * Prefer the IDX communitySlug already on the listing. When a test fixture or
 * older record omitted it, rematch the same structured fields the feed uses.
 */
export function communitySlugForListing(listing: Listing): string | undefined {
  const existing = listing.address.communitySlug?.trim();
  if (existing) return existing;
  return matchCommunitySlug([listing.subdivision, listing.address.line1]);
}

/**
 * Top-right card label. Mapped communities use the site display name, plus the
 * city unless the community name already is the city (Boulder City). Unmapped
 * listings show the city only — never a raw MLS subdivision such as "none".
 */
export function locationLabelFor(listing: Listing): string {
  const city = (listing.address.city ?? "").trim();
  const slug = communitySlugForListing(listing);
  const community = slug ? getCommunity(slug) : undefined;
  if (community?.name) {
    if (city && !samePlace(community.name, city)) return `${community.name}, ${city}`;
    return community.name;
  }
  return city;
}

export type ListingFinder = (filters?: ListingFilters) => Promise<ListingResult>;

function daysSince(iso: string, now: Date): number | null {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  return Math.floor((now.getTime() - t) / 86_400_000);
}

export function isNewListing(listing: Listing, now: Date): boolean {
  if (typeof listing.daysOnMarket === "number" && listing.daysOnMarket >= 0) {
    return listing.daysOnMarket <= NEW_LISTING_DAYS;
  }
  const days = daysSince(listing.listedDate, now);
  return days != null && days <= NEW_LISTING_DAYS;
}

export function priceDropAmount(listing: Listing): number | null {
  const history = listing.history ?? [];
  let prior = 0;
  for (const event of history) {
    if (typeof event.price === "number" && event.price > listing.listPrice) {
      prior = Math.max(prior, event.price);
    }
  }
  if (prior > listing.listPrice) return prior - listing.listPrice;
  return null;
}

function dropLabel(amount: number): string {
  if (amount >= 1000) return `Price Drop -$${Math.round(amount / 1000)}K`;
  return `Price Drop -$${amount.toLocaleString("en-US")}`;
}

export function badgeFor(listing: Listing, now: Date): ListingBadge | null {
  const drop = priceDropAmount(listing);
  if (drop && drop > 0) return { kind: "drop", label: dropLabel(drop), amount: drop };
  if (isNewListing(listing, now)) return { kind: "new", label: "New Listing" };
  return null;
}

function isSingleFamily(listing: Listing): boolean {
  return listing.propertyType === "Single Family";
}

function inPrice(listing: Listing, criteria: SearchCriteria): boolean {
  return listing.listPrice >= criteria.minPrice && listing.listPrice <= criteria.maxPrice;
}

function inCity(listing: Listing, criteria: SearchCriteria): boolean {
  const city = listing.address.city.trim().toLowerCase();
  return criteria.cities.some((want) => want.trim().toLowerCase() === city);
}

function rank(a: PickedListing, b: PickedListing, now: Date): number {
  const score = (item: PickedListing) => {
    let n = 0;
    if (item.badge?.kind === "new" || isNewListing(item.listing, now)) n += 300;
    if (item.badge?.kind === "drop") n += 250 + Math.min(item.badge.amount / 1000, 50);
    if (item.listing.photos[0]) n += 20;
    n -= item.listing.daysOnMarket ?? 30;
    return n;
  };
  return score(b) - score(a);
}

export function selectListings(listings: readonly Listing[], criteria: SearchCriteria, now: Date): PickedListing[] {
  const matched = listings.filter(
    (listing) =>
      listing.status === "Active" &&
      listing.listPrice > 0 &&
      isSingleFamily(listing) &&
      inPrice(listing, criteria) &&
      inCity(listing, criteria),
  );
  const picked = matched.map((listing) => ({
    listing,
    badge: badgeFor(listing, now),
    url: listingUrl(listing.mlsNumber || listing.id),
    neighborhood: locationLabelFor(listing),
  }));
  picked.sort((a, b) => rank(a, b, now));
  const withPhoto = picked.filter((item) => item.listing.photos[0]);
  const pool = withPhoto.length >= MIN_LISTINGS ? withPhoto : picked;
  return pool.slice(0, MAX_LISTINGS);
}

export async function findListingsForCriteria(
  criteria: SearchCriteria,
  opts: { getListings?: ListingFinder; now?: Date } = {},
): Promise<PickedListing[]> {
  const getListings = opts.getListings ?? defaultGetListings;
  const now = opts.now ?? new Date();
  const pages = await Promise.all(
    criteria.cities.map((city) =>
      getListings({
        city,
        minPrice: criteria.minPrice,
        maxPrice: criteria.maxPrice,
        propertyType: "Single Family",
        status: "Active",
        limit: 24,
      }),
    ),
  );
  const listings = pages.flatMap((page) => page.listings);
  return selectListings(listings, criteria, now);
}

export function formatPrice(n: number): string {
  return n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });
}

export function compactPrice(n: number): string {
  if (n >= 1_000_000) {
    const millions = n / 1_000_000;
    return `$${millions % 1 === 0 ? millions.toFixed(0) : millions.toFixed(2).replace(/0$/, "")}M`;
  }
  if (n >= 1000) return `$${Math.round(n / 1000)}K`;
  return formatPrice(n);
}

export function subjectFor(listings: readonly PickedListing[]): string {
  const first = listings[0];
  if (!first) return "Homes picked for you";
  const city = first.listing.address.city || "Las Vegas";
  const price = compactPrice(first.listing.listPrice);
  const extra = listings.length - 1;
  const extraNew = listings.slice(1).filter((item) => item.badge?.kind === "new" || isNewListing(item.listing, new Date())).length;
  if (extra <= 0) return `A ${city} home for you at ${price}`;
  if (extraNew === extra) {
    return `A ${city} home for you at ${price} and ${extra} more new listing${extra === 1 ? "" : "s"}`;
  }
  return `A ${city} home for you at ${price} and ${extra} more listing${extra === 1 ? "" : "s"}`;
}
