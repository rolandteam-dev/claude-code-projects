/**
 * Follow Up Boss "Unsubscribed" tag → stop the home value digest.
 *
 * The FUB import used to map every contact as subscribed and then preserve
 * that flag on re-sync, so an Unsubscribed tag never stopped mail. Direction
 * is one-way: the tag can unsubscribe a homeowner; a missing tag never
 * re-subscribes anyone.
 *
 * The digest also skips anyone currently on the FUB Unsubscribed list, so a
 * tagged lead is excluded even before the next contact sync writes
 * subscribed=false.
 */
import type { Homeowner } from "./store";

/** Canonical Follow Up Boss tag. Match is case-insensitive. */
export const FUB_UNSUBSCRIBED_TAG = "Unsubscribed";

export type FubUnsubscribedIndex = {
  emails: Set<string>;
  personIds: Set<string>;
  ok: boolean;
  error?: string;
  scanned: number;
};

export function personTagNames(person: unknown): string[] {
  if (!person || typeof person !== "object") return [];
  const tags = (person as { tags?: unknown }).tags;
  if (!Array.isArray(tags)) return [];
  return tags
    .map((tag) => {
      if (typeof tag === "string") return tag;
      if (tag && typeof tag === "object" && "name" in tag) return String((tag as { name?: unknown }).name ?? "");
      return String(tag ?? "");
    })
    .map((tag) => tag.trim())
    .filter(Boolean);
}

/** True when the FUB person carries the Unsubscribed tag (any casing). */
export function hasFubUnsubscribedTag(personOrTags: unknown): boolean {
  const tags = Array.isArray(personOrTags) ? personOrTags.map((t) => String(t)) : personTagNames(personOrTags);
  const want = FUB_UNSUBSCRIBED_TAG.toLowerCase();
  return tags.some((tag) => tag.trim().toLowerCase() === want);
}

export function emptyUnsubscribedIndex(error?: string): FubUnsubscribedIndex {
  return { emails: new Set(), personIds: new Set(), ok: !error, error, scanned: 0 };
}

export function isFubUnsubscribedHomeowner(
  h: Pick<Homeowner, "email" | "fubPersonId">,
  index: Pick<FubUnsubscribedIndex, "emails" | "personIds">,
): boolean {
  const email = h.email.trim().toLowerCase();
  if (email && index.emails.has(email)) return true;
  const id = h.fubPersonId?.trim();
  if (id && index.personIds.has(id)) return true;
  return false;
}

function safeFubUrl(base: string, u: string | null): string | null {
  if (!u) return null;
  return u.startsWith(`${base}/`) ? u : null;
}

/**
 * Read every Follow Up Boss person tagged Unsubscribed. Read-only. A missing
 * API key or a FUB error returns ok:false and an empty index so callers can
 * fall back to the store's subscribed flag.
 */
export async function loadFubUnsubscribedIndex(
  opts: { maxPages?: number; fetchImpl?: typeof fetch } = {},
): Promise<FubUnsubscribedIndex> {
  const key = process.env.FUB_API_KEY;
  if (!key) return emptyUnsubscribedIndex("FUB_API_KEY not set");

  const { FUB_BASE, fubHeaders } = await import("./fubMap");
  const fetchImpl = opts.fetchImpl ?? fetch;
  const maxPages = Math.min(Math.max(opts.maxPages ?? 50, 1), 200);
  const headers = fubHeaders(key);
  const emails = new Set<string>();
  const personIds = new Set<string>();
  let scanned = 0;
  let pageUrl: string | null =
    `${FUB_BASE}/v1/people?limit=100&tags=${encodeURIComponent(FUB_UNSUBSCRIBED_TAG)}&fields=allFields`;

  try {
    for (let page = 0; page < maxPages && pageUrl; page++) {
      const res = await fetchImpl(pageUrl, { headers });
      if (!res.ok) {
        return { emails, personIds, ok: false, error: `FUB ${res.status}`, scanned };
      }
      const data = (await res.json()) as { people?: unknown[]; _metadata?: { nextLink?: string } };
      const people = Array.isArray(data.people) ? data.people : [];
      if (people.length === 0) break;

      for (const person of people) {
        scanned++;
        if (!person || typeof person !== "object") continue;
        const row = person as { id?: unknown; emails?: Array<{ value?: unknown }>; tags?: unknown };
        // Trust the tag filter, and also keep anyone whose tags array matches
        // case-insensitively in case FUB returns a differently-cased tag.
        if (Array.isArray(row.tags) && row.tags.length > 0 && !hasFubUnsubscribedTag(row)) continue;
        if (row.id != null && String(row.id).trim()) personIds.add(String(row.id).trim());
        const list = Array.isArray(row.emails) ? row.emails : [];
        for (const entry of list) {
          const email = String(entry?.value ?? "")
            .trim()
            .toLowerCase();
          if (email) emails.add(email);
        }
      }

      pageUrl = safeFubUrl(FUB_BASE, data?._metadata?.nextLink ?? null);
    }
  } catch (e) {
    return { emails, personIds, ok: false, error: String(e), scanned };
  }

  return { emails, personIds, ok: true, scanned };
}
