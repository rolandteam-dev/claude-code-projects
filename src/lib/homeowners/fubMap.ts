/**
 * Shared Follow Up Boss → Homeowner mapping. Used by both the bulk importer
 * (cron/fub-sync) and the real-time webhook (webhooks/fub) so a contact lands
 * the same way no matter which path brought it in.
 *
 * The dashboard token is a keyed HMAC of the FUB person id, so importing the
 * same person twice updates the same record (and its estimate/view/subscription
 * history) instead of duplicating it.
 */
import { createHmac } from "crypto";
import type { Homeowner, HomeownerAddress } from "./store";
import { eligibilityBucket, isEligible } from "./eligibility";
import { hasFubUnsubscribedTag } from "./fubUnsubscribed";
import { storedZip } from "./zip";

export const FUB_BASE = "https://api.followupboss.com";

export function fubAuthHeader(key: string): string {
  return `Basic ${Buffer.from(`${key}:`).toString("base64")}`;
}

/**
 * Standard headers for a Follow Up Boss API call. Always sends Authorization +
 * X-System; adds X-System-Key when FUB_X_SYSTEM_KEY is set. FUB requires the
 * system key specifically on webhook-registration calls (it 403s without it),
 * and sending it on every call is harmless, so this is used everywhere. Request
 * a registered system name + key from FUB and store them as FUB_X_SYSTEM /
 * FUB_X_SYSTEM_KEY.
 */
export function fubHeaders(key: string, extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: fubAuthHeader(key),
    "X-System": process.env.FUB_X_SYSTEM || "TheRolandTeamWebsite",
  };
  const systemKey = process.env.FUB_X_SYSTEM_KEY;
  if (systemKey) headers["X-System-Key"] = systemKey;
  return { ...headers, ...(extra ?? {}) };
}

export function tokenForFub(id: string): string {
  const salt = process.env.HOMEOWNER_TOKEN_SALT || process.env.CRON_SECRET || "roland-fallback-salt";
  return createHmac("sha256", salt).update(`fub:${id}`).digest("hex").slice(0, 24);
}

/* eslint-disable @typescript-eslint/no-explicit-any */
function mapAddress(a: any): HomeownerAddress | null {
  const street = String(a?.street || a?.streetAddress || "").trim();
  if (!street) return null;
  return {
    street,
    city: String(a?.city || "").trim(),
    // Do NOT default a missing state to "NV" — that invented Nevada addresses
    // for out-of-state contacts. Mailing eligibility is judged on ZIP, not state.
    state: String(a?.state || "").trim(),
    zip: storedZip(a?.code || a?.zip || ""),
  };
}

/** Every street on the contact, in Follow Up Boss order. Blank streets are dropped. */
export function personAddresses(person: any): HomeownerAddress[] {
  const addrs: any[] = Array.isArray(person?.addresses) ? person.addresses : [];
  const out: HomeownerAddress[] = [];
  for (const a of addrs) {
    const mapped = mapAddress(a);
    if (mapped) out.push(mapped);
  }
  return out;
}

/** First street. The dashboard and seller-report gate still use this one. */
export function pickAddress(person: any): HomeownerAddress | null {
  return personAddresses(person)[0] ?? null;
}

function homeownerFrom(person: any, addresses: HomeownerAddress[]): Homeowner {
  const primary = addresses[0];
  const now = new Date().toISOString();
  return {
    id: `fub-${person.id}`,
    token: tokenForFub(String(person.id)),
    firstName: person.firstName ?? "",
    lastName: person.lastName ?? "",
    email: String(person?.emails?.[0]?.value ?? ""),
    phone: person.phones?.[0]?.value ?? undefined,
    address: primary.street,
    city: primary.city,
    state: primary.state,
    zip: primary.zip,
    addresses,
    // Unsubscribed is one-way: the tag stops mail. Absence of the tag does
    // not re-subscribe anyone — upsertContacts preserves an existing false.
    subscribed: !hasFubUnsubscribedTag(person),
    source: "fub",
    fubPersonId: String(person.id),
    createdAt: now,
    updatedAt: now,
    estimates: [],
    views: [],
  };
}

/**
 * Map a FUB person into a row the daily reports can match. Keeps every street,
 * including out-of-state and blank-ZIP addresses. Returns null only when there
 * is no street or the email is not a real address.
 *
 * Value emails and seller reports still require a Nevada ZIP on the primary
 * (first) address via `personToHomeowner` / `isEligible`. A recovered ZIP is
 * used at match time and is not written into `zip`, so a blank ZIP field does
 * not start mail.
 */
export function personForStore(person: any): Homeowner | null {
  const addresses = personAddresses(person);
  if (!addresses.length) return null;
  const email = String(person?.emails?.[0]?.value ?? "");
  if (eligibilityBucket({ email, zip: "" }) === "invalid-email") return null;
  return homeownerFrom(person, addresses);
}

/**
 * Nevada-eligible homeowner. Seller reports and any caller that must not mail
 * out of state use this. The returned record still carries every street so a
 * seller upsert does not wipe the extra addresses.
 */
export function personToHomeowner(person: any): Homeowner | null {
  const stored = personForStore(person);
  if (!stored) return null;
  if (!isEligible({ email: stored.email, state: stored.state, zip: stored.zip })) return null;
  return stored;
}
/* eslint-enable @typescript-eslint/no-explicit-any */
