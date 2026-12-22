/**
 * Edge-safe listing existence check used by middleware so a removed MLS
 * number returns HTTP 410 on the original /listings/:id URL ( crawlers stop
 * coming back). Uses the visitor API key and forwards the real client IP.
 */
import { extractClientIp, repliersForwardedForHeader } from "./repliersHeaders";
import { listingGoneHtml, listingThrottleHtml } from "./listingGoneHtml";

const API_BASE = "https://api.repliers.io";

export type ListingGateResult =
  | { kind: "pass" }
  | { kind: "gone" }
  | { kind: "throttled"; retryAfter: string | null }
  | { kind: "blocked" };

export async function gateListingRequest(
  id: string,
  headers: Headers,
): Promise<ListingGateResult> {
  const provider = (process.env.IDX_PROVIDER ?? "").trim().toLowerCase();
  if (provider === "reso") return { kind: "pass" };
  const key = process.env.REPLIERS_API_KEY?.trim();
  // No live Repliers feed: every listing URL is gone (the mock provider has none).
  if (!key) return { kind: "gone" };
  const boardId = (process.env.REPLIERS_BOARD_ID ?? "193").trim();
  const ip = extractClientIp(headers);
  const reqHeaders: Record<string, string> = {
    "REPLIERS-API-KEY": key,
    "Content-Type": "application/json",
    ...repliersForwardedForHeader(ip),
  };
  try {
    const res = await fetch(
      `${API_BASE}/listings/${encodeURIComponent(id)}?boardId=${encodeURIComponent(boardId)}`,
      { headers: reqHeaders, cache: "no-store" },
    );
    if (res.status === 404) return { kind: "gone" };
    if (res.status === 429) return { kind: "throttled", retryAfter: res.headers.get("retry-after") };
    if (res.status === 403) return { kind: "blocked" };
    return { kind: "pass" };
  } catch {
    return { kind: "pass" };
  }
}

export function listingGoneResponse(): Response {
  return new Response(listingGoneHtml(), {
    status: 410,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-robots-tag": "noindex",
    },
  });
}

export function listingThrottleResponse(retryAfter: string | null): Response {
  const headers: Record<string, string> = {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
  };
  if (retryAfter) headers["retry-after"] = retryAfter;
  return new Response(listingThrottleHtml(retryAfter), { status: 429, headers });
}

export function listingBlockedResponse(): Response {
  return new Response(listingGoneHtml().replace("This listing is no longer available", "Listing unavailable"), {
    status: 403,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}
