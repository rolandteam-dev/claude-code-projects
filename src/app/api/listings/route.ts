import { NextResponse } from "next/server";
import { lookupListing } from "@/lib/idx/provider";
import { repliersFirewallResponse } from "@/lib/idx/repliersHttpResponse";
import type { Listing } from "@/lib/idx/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Listings by id — used by the portal's Saved Homes page, which only knows the
 * ids the client saved in their browser and needs the current MLS record for
 * each (price and status change after a home is saved).
 *
 *   GET /api/listings?ids=123,456
 *
 * Ids that 404 at Repliers are returned in `gone` so the browser can drop them.
 * 429/403 are passed through and never retried.
 */

const MAX_IDS = 30;

export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const ids = (searchParams.get("ids") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, MAX_IDS);

  if (ids.length === 0) {
    return NextResponse.json({ listings: [], gone: [] });
  }

  try {
    const results = await Promise.all(ids.map((id) => lookupListing(id)));
    const listings: Listing[] = [];
    const gone: string[] = [];
    results.forEach((lookup, i) => {
      if (lookup.status === "ok") listings.push(lookup.listing);
      else gone.push(ids[i]);
    });

    return NextResponse.json(
      { listings, gone, missing: gone.length },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (err) {
    const firewall = repliersFirewallResponse(err);
    if (firewall) return firewall;
    throw err;
  }
}
