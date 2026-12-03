/**
 * Public-records property lookup — the fallback for homes that aren't in the MLS.
 *
 * Our comp engine (`lib/idx/estimate`) needs the subject home's beds/baths/sqft.
 * For a home that has transacted on the GLVAR MLS, `nvValue.resolveProperty`
 * gets those. For one that HASN'T (new construction, long-held, never listed),
 * the MLS has no record — so we look the home up in public-records / assessor
 * data instead and value it with the SAME comp engine. This closes the gap with
 * Fello, which also valued homes off public records.
 *
 * Provider-agnostic and OFF by default: `PROPERTY_DATA_PROVIDER` selects the
 * source ("rentcast" today) and `PROPERTY_DATA_API_KEY` authenticates. With
 * neither set, every call is a no-op (returns null) — so nothing changes until it
 * is deliberately configured, and the MLS path is untouched.
 *
 * We NEVER invent attributes: a lookup returns facts only when the source holds a
 * real record with a usable sqft AND beds; otherwise null, and `valueHome` falls
 * through to asking the homeowner for the details.
 */

export type PublicRecordFacts = {
  beds: number;
  baths: number;
  sqft: number;
  propertyType: string;
  style: string;
  /** which source answered — surfaced in the admin diagnostic. */
  source: string;
};

/* eslint-disable @typescript-eslint/no-explicit-any */
function num(...vals: any[]): number {
  for (const v of vals) {
    const x = Number(v);
    if (Number.isFinite(x) && x > 0) return x;
  }
  return 0;
}

/** The configured provider, lowercased; "" / "off" means disabled. */
export function publicRecordsProvider(): string {
  return (process.env.PROPERTY_DATA_PROVIDER ?? "").trim().toLowerCase();
}

/** True when a provider + key are configured (so a lookup can actually run). */
export function publicRecordsConfigured(): boolean {
  const p = publicRecordsProvider();
  return !!p && p !== "off" && (process.env.PROPERTY_DATA_API_KEY ?? "").trim() !== "";
}

/**
 * A TRANSIENT provider failure — rate limit, bad/blocked key, server error, or a
 * network/timeout/parse error. Distinct from a clean "no record for this address"
 * (which the lookup returns as `null`). Callers MUST NOT treat this as a definitive
 * no-value: e.g. the re-value backfill stops the run instead of marking the home
 * value-checked, so a provider outage never starts a 90-day cooldown.
 */
export class ProviderUnavailableError extends Error {
  readonly kind: "rate_limited" | "auth" | "error";
  readonly status?: number;
  constructor(kind: "rate_limited" | "auth" | "error", detail: string, status?: number) {
    super(detail);
    this.name = "ProviderUnavailableError";
    this.kind = kind;
    this.status = status;
  }
}

/**
 * Map a provider HTTP status to a disposition:
 *   - "no_data"      — the provider has no record for THIS address (404, or another
 *                      request-specific 4xx like 400/422 for an unparseable address).
 *                      Definitive; safe to cache/cooldown. Returned as `null`.
 *   - "rate_limited" — 429. Transient; do not cooldown, stop the run.
 *   - "auth"         — 401/403 (bad/blocked/missing key). Not address-specific; stop.
 *   - "error"        — 5xx / anything else. Transient; do not cooldown, stop the run.
 */
export function classifyProviderStatus(status: number): "no_data" | "rate_limited" | "auth" | "error" {
  if (status === 429) return "rate_limited";
  if (status === 401 || status === 403) return "auth";
  if (status >= 500) return "error";
  return "no_data"; // 404 and other request-specific 4xx → no record for this address
}

/**
 * Resolve beds/baths/sqft (+ type) for an address from public-records data.
 * Returns null when the provider is off/unconfigured, the address is unusable,
 * the lookup fails, or the record lacks a real sqft + beds (never fabricated).
 */
export async function resolvePropertyFromPublicRecords(input: {
  address?: string;
  city?: string;
  state?: string;
  zip?: string;
}): Promise<PublicRecordFacts | null> {
  const provider = publicRecordsProvider();
  const key = (process.env.PROPERTY_DATA_API_KEY ?? "").trim();
  if (!provider || provider === "off" || !key) return null; // OFF by default

  const address = (input.address ?? "").trim();
  if (!address) return null;
  const full = [
    address,
    (input.city ?? "").trim(),
    `${(input.state ?? "").trim()} ${(input.zip ?? "").trim()}`.trim(),
  ]
    .filter(Boolean)
    .join(", ");

  switch (provider) {
    case "rentcast":
      return rentcast(full, key);
    // Add providers here (attom, …) — same return shape, selected by env.
    default:
      return null; // unknown provider → no-op rather than a hard failure
  }
}

/**
 * RentCast property records (developers.rentcast.io): GET /v1/properties?address=
 * Auth via the `X-Api-Key` header. Returns the property's assessor-style record
 * (bedrooms / bathrooms / squareFootage / propertyType).
 */
async function rentcast(fullAddress: string, key: string): Promise<PublicRecordFacts | null> {
  const url = `https://api.rentcast.io/v1/properties?address=${encodeURIComponent(fullAddress)}`;
  let res: Response;
  try {
    res = await fetch(url, {
      headers: { "X-Api-Key": key, accept: "application/json" },
      // Never hang a value/digest request on a slow upstream.
      signal: AbortSignal.timeout(8000),
    });
  } catch (e) {
    // timeout / network / abort — transient, NOT a definitive no-record.
    throw new ProviderUnavailableError("error", `rentcast properties fetch failed: ${String(e).slice(0, 180)}`);
  }
  if (!res.ok) {
    const disp = classifyProviderStatus(res.status);
    if (disp === "no_data") return null; // no record for this address — definitive
    throw new ProviderUnavailableError(disp, `rentcast properties HTTP ${res.status}`, res.status);
  }
  let data: any;
  try {
    data = await res.json();
  } catch (e) {
    throw new ProviderUnavailableError("error", `rentcast properties parse failed: ${String(e).slice(0, 180)}`);
  }
  const rec = Array.isArray(data) ? data[0] : (data?.properties?.[0] ?? data);
  if (!rec || typeof rec !== "object") return null; // empty 2xx — no record, do not fabricate
  const sqft = num(rec.squareFootage, rec.squareFeet, rec.livingArea);
  const beds = num(rec.bedrooms, rec.beds);
  if (sqft <= 0 || beds <= 0) return null; // record lacks usable sqft/beds — do not fabricate
  const propertyType = String(rec.propertyType ?? "").trim();
  return {
    beds,
    baths: num(rec.bathrooms, rec.baths),
    sqft,
    propertyType,
    style: propertyType,
    source: "rentcast",
  };
}

export type PublicRecordAvm = { value: number; low?: number; high?: number; source: string };

/**
 * Provider AVM value for an address — the LAST resort, used when neither the MLS
 * nor the comp engine can price the home. Needs only an address (no beds/sqft),
 * so it can value homes we have no facts for at all. Returns null when
 * off/unconfigured or when the provider has no value. A different model than our
 * comp number, so callers tag the result's source "avm".
 */
export async function publicRecordsAvm(input: {
  address?: string;
  city?: string;
  state?: string;
  zip?: string;
}): Promise<PublicRecordAvm | null> {
  const provider = publicRecordsProvider();
  const key = (process.env.PROPERTY_DATA_API_KEY ?? "").trim();
  if (!provider || provider === "off" || !key) return null; // OFF by default

  const address = (input.address ?? "").trim();
  if (!address) return null;
  const full = [
    address,
    (input.city ?? "").trim(),
    `${(input.state ?? "").trim()} ${(input.zip ?? "").trim()}`.trim(),
  ]
    .filter(Boolean)
    .join(", ");

  switch (provider) {
    case "rentcast":
      return rentcastAvm(full, key);
    default:
      return null;
  }
}

/** RentCast AVM: GET /v1/avm/value?address= → { price, priceRangeLow, priceRangeHigh }. */
async function rentcastAvm(fullAddress: string, key: string): Promise<PublicRecordAvm | null> {
  const url = `https://api.rentcast.io/v1/avm/value?address=${encodeURIComponent(fullAddress)}`;
  let res: Response;
  try {
    res = await fetch(url, {
      headers: { "X-Api-Key": key, accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    });
  } catch (e) {
    throw new ProviderUnavailableError("error", `rentcast avm fetch failed: ${String(e).slice(0, 180)}`);
  }
  if (!res.ok) {
    const disp = classifyProviderStatus(res.status);
    if (disp === "no_data") return null; // no value for this address — definitive
    throw new ProviderUnavailableError(disp, `rentcast avm HTTP ${res.status}`, res.status);
  }
  let data: any;
  try {
    data = await res.json();
  } catch (e) {
    throw new ProviderUnavailableError("error", `rentcast avm parse failed: ${String(e).slice(0, 180)}`);
  }
  const value = num(data.price, data.value, data.priceEstimate);
  if (value <= 0) return null; // no value — do not fabricate
  const low = num(data.priceRangeLow, data.rangeLow);
  const high = num(data.priceRangeHigh, data.rangeHigh);
  return { value, low: low || undefined, high: high || undefined, source: "rentcast-avm" };
}
/* eslint-enable @typescript-eslint/no-explicit-any */
