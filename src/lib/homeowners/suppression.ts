/**
 * Follow Up Boss "do not mail" signals for the seller home-report auto-send.
 *
 * `eligibility.ts` judges the address and email format. This judges the
 * CONTACT: a lead an agent or a vendor already marked as bounced, unsubscribed
 * or off-limits must not be mailed a report, however valid the address is.
 * It matters most for a backfill of old leads, which is where most of these
 * tags live (a brand-new lead rarely carries one).
 *
 * Tags are compared after dropping case, spaces, underscores and hyphens, so
 * "NO_MARKETING", "No Marketing" and "no-marketing" are the same tag.
 *
 * Phone-only tags are deliberately NOT here: NOTEXT, DNC REGISTERED and
 * Y_DNC_REGISTRY_TRUE block texting and calling, not email.
 *
 * Tuning without a deploy:
 *   SELLER_SUPPRESS_TAGS_EXTRA   comma-separated extra tags to suppress
 *   SELLER_SUPPRESS_TAGS_IGNORE  comma-separated built-in tags to allow
 *                                (for example NO_EMAIL, if that tag is only
 *                                used to pause Ylopo listing alerts)
 */

/** Built-in suppressing tags, in normalized form (see `normalizeTag`). */
export const SUPPRESS_TAGS: readonly string[] = [
  "nomarketing", // NO_MARKETING
  "bounced", // Bounced
  "nocontact", // NOCONTACT, "no contact"
  "donotcontact", // Do_Not_Contact
  "donotemail", // Do Not Email
  "donotsurface", // do-not-surface
  "noemail", // NO_EMAIL (also Ylopo's tag for pausing listing alerts)
  "listingalertunsub", // LISTING_ALERT_UNSUB
  "unsubscribed", // Unsubscribed
];

/** Stages that mean the lead was thrown out. */
const SUPPRESS_STAGES: readonly string[] = ["trash"];

export function normalizeTag(tag: unknown): string {
  return String(tag ?? "")
    .toLowerCase()
    .replace(/[\s_-]+/g, "");
}

function csvSet(value: string | undefined): Set<string> {
  return new Set(
    (value ?? "")
      .split(",")
      .map(normalizeTag)
      .filter(Boolean)
  );
}

/** The active suppression set: built-ins, minus IGNORE, plus EXTRA. */
export function suppressionSet(env: Record<string, string | undefined> = process.env): Set<string> {
  const set = new Set(SUPPRESS_TAGS);
  for (const t of csvSet(env.SELLER_SUPPRESS_TAGS_IGNORE)) set.delete(t);
  for (const t of csvSet(env.SELLER_SUPPRESS_TAGS_EXTRA)) set.add(t);
  return set;
}

/**
 * Why this contact must not be mailed, or null when nothing blocks it.
 * The reason names the matching tag as it appears on the contact, so a skipped
 * lead in the admin dry run says exactly what to look at in FUB.
 */
export function suppressionReason(
  person: { tags?: unknown; stage?: unknown } | null | undefined,
  env: Record<string, string | undefined> = process.env
): string | null {
  const set = suppressionSet(env);
  const tags: unknown[] = Array.isArray(person?.tags) ? (person!.tags as unknown[]) : [];
  for (const tag of tags) {
    if (set.has(normalizeTag(tag))) return `suppressed by tag "${String(tag).trim()}"`;
  }
  const stage = normalizeTag(person?.stage);
  if (stage && SUPPRESS_STAGES.includes(stage)) return `suppressed by stage "${String(person?.stage).trim()}"`;
  return null;
}
