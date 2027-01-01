/**
 * Signed HomeAlerts click URLs. Built on the buyer-link secret from #238.
 * Destinations are rebuilt on the server from the opened action.
 */
import { sealBuyerAction, type BuyerActionClaims } from "@/lib/buyer/link";
import {
  HOME_ALERTS_CLICK_PATH,
  HOME_ALERTS_UNSUBSCRIBE_PATH,
  listingUrl,
  ruusterBaseUrl,
  searchUrl,
  sellerUrl,
  withHomeAlertsUtm,
} from "./brand";
import type { SearchCriteria } from "./criteria";
import type { PickedListing } from "./listings";
import type { TemplateLinks } from "./template";
import { resolveAgentLoftListingUrl } from "./listingDestination";

function signedPathUrl(path: string, token: string, env: NodeJS.ProcessEnv): string {
  const url = new URL(path, `${ruusterBaseUrl(env)}/`);
  url.searchParams.set("t", token);
  return withHomeAlertsUtm(url.toString());
}

export function clickUrl(token: string, env: NodeJS.ProcessEnv = process.env): string {
  return signedPathUrl(HOME_ALERTS_CLICK_PATH, token, env);
}

export function unsubscribeApiUrl(token: string, env: NodeJS.ProcessEnv = process.env): string {
  return signedPathUrl(HOME_ALERTS_UNSUBSCRIBE_PATH, token, env);
}

function mint(email: string, claims: BuyerActionClaims, now?: Date): string | null {
  return sealBuyerAction(email, claims, now ? { now } : {});
}

export function buildTemplateLinks(args: {
  email: string;
  listings: readonly PickedListing[];
  criteria: SearchCriteria;
  now?: Date;
  env?: NodeJS.ProcessEnv;
}): TemplateLinks | null {
  const env = args.env ?? process.env;
  const listingTokens = new Map<string, string>();
  for (const item of args.listings) {
    const token = mint(
      args.email,
      {
        action: "listing",
        listingId: item.listing.mlsNumber || item.listing.id,
        city: item.listing.address.city,
        price: item.listing.listPrice,
      },
      args.now,
    );
    if (!token) return null;
    listingTokens.set(item.listing.id, token);
  }
  const search = mint(
    args.email,
    {
      action: "search",
      cities: args.criteria.cities,
      minPrice: args.criteria.minPrice,
      maxPrice: args.criteria.maxPrice,
      city: args.criteria.cities[0],
    },
    args.now,
  );
  const seller = mint(args.email, { action: "seller" }, args.now);
  const pause = mint(args.email, { action: "pause" }, args.now);
  const unsubscribe = mint(args.email, { action: "unsubscribe" }, args.now);
  if (!search || !seller || !pause || !unsubscribe) return null;
  return {
    listing: (item) => clickUrl(listingTokens.get(item.listing.id) ?? "", env),
    search: clickUrl(search, env),
    seller: clickUrl(seller, env),
    pause: clickUrl(pause, env),
    unsubscribe: unsubscribeApiUrl(unsubscribe, env),
  };
}

export function destinationFor(claims: {
  action: string;
  listingId?: string;
  cities?: string[];
  city?: string;
}): string {
  if (claims.action === "listing" && claims.listingId) return listingUrl(claims.listingId);
  if (claims.action === "search") {
    return searchUrl({ cities: claims.cities?.length ? claims.cities : claims.city ? [claims.city] : ["Henderson", "Las Vegas"] });
  }
  if (claims.action === "seller") return sellerUrl();
  return withHomeAlertsUtm(ruusterBaseUrl());
}

/** Click-time destination. Listing URLs are resolved so AgentLoft's MLS redirect cannot strip UTMs. */
export async function resolveDestination(
  claims: {
    action: string;
    listingId?: string;
    cities?: string[];
    city?: string;
  },
  resolveListingUrl: (mlsNumber: string) => Promise<string> = resolveAgentLoftListingUrl,
): Promise<string> {
  if (claims.action === "listing" && claims.listingId) return resolveListingUrl(claims.listingId);
  return destinationFor(claims);
}
