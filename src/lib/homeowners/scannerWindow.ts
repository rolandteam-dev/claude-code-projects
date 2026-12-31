/**
 * Corporate mail scanners open tracked links shortly after delivery. A home
 * value click or dashboard view inside this window of the person's most recent
 * home value send is treated as a scanner, not engagement.
 */
export const SCANNER_CLICK_WINDOW_SECONDS = 90;
export const SCANNER_CLICK_WINDOW_MS = SCANNER_CLICK_WINDOW_SECONDS * 1000;

/**
 * True when `at` falls within SCANNER_CLICK_WINDOW_SECONDS after `lastEmailedAt`.
 * Missing or unparseable send times are not treated as scanner hits, so a real
 * click with no send stamp still counts.
 */
export function isLikelyScannerClick(
  lastEmailedAt: string | undefined | null,
  at: Date | string | number = new Date(),
): boolean {
  if (!lastEmailedAt) return false;
  const sent = Date.parse(lastEmailedAt);
  if (!Number.isFinite(sent)) return false;
  const when = at instanceof Date ? at.getTime() : typeof at === "number" ? at : Date.parse(String(at));
  if (!Number.isFinite(when)) return false;
  const elapsed = when - sent;
  return elapsed >= 0 && elapsed < SCANNER_CLICK_WINDOW_MS;
}
