/**
 * Render one sample HomeAlerts email without sending it.
 * Uses injected listings in tests. Live preview may call the IDX provider.
 */
import { fallbackCriteria, resolveCriteria, type SearchCriteria } from "./criteria";
import { findListingsForCriteria, selectListings, type ListingFinder, type PickedListing } from "./listings";
import { buildTemplateLinks } from "./links";
import { renderRuusterEmail, type RenderedEmail } from "./template";
import { resolveSender, type AssignedAgent } from "./sender";
import type { Listing } from "@/lib/idx/types";
import { PREVIEW_LISTINGS } from "./fixtures";

export const PREVIEW_EMAIL = "preview@example.com";

export async function renderPreview(opts: {
  firstName?: string;
  email?: string;
  criteria?: SearchCriteria;
  listings?: Listing[];
  getListings?: ListingFinder;
  agent?: AssignedAgent | null;
  now?: Date;
  env?: NodeJS.ProcessEnv;
}): Promise<{ rendered: RenderedEmail; listings: PickedListing[]; criteria: SearchCriteria } | { error: string }> {
  const env = opts.env ?? process.env;
  const now = opts.now ?? new Date();
  const criteria = opts.criteria ?? resolveCriteria({ env }) ?? fallbackCriteria();
  let listings = opts.listings
    ? selectListings(opts.listings, criteria, now)
    : await findListingsForCriteria(criteria, { getListings: opts.getListings, now });
  if (!listings.length) listings = selectListings(PREVIEW_LISTINGS, { ...criteria, cities: ["Henderson"] }, now);
  if (!listings.length) return { error: "no listings matched" };
  const email = opts.email ?? PREVIEW_EMAIL;
  const links = buildTemplateLinks({ email, listings, criteria, now, env });
  if (!links) return { error: "BUYER_LINK_SECRET is not set" };
  const rendered = renderRuusterEmail({
    firstName: opts.firstName ?? "Alex",
    listings,
    criteria,
    sender: resolveSender(opts.agent ?? null, env),
    links,
    env,
  });
  return { rendered, listings, criteria };
}
