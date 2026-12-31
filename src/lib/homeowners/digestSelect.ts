/**
 * Digest recipient selection helpers. The cron still owns eligibility, warm-
 * first, and batch caps; this module is the FUB Unsubscribed skip so a tagged
 * lead is left out even while the store still has subscribed=true.
 */
import { isFubUnsubscribedHomeowner, type FubUnsubscribedIndex } from "./fubUnsubscribed";
import type { Homeowner } from "./store";

export function skipFubUnsubscribed(
  list: Homeowner[],
  index: Pick<FubUnsubscribedIndex, "emails" | "personIds">,
): { kept: Homeowner[]; skipped: Homeowner[] } {
  const kept: Homeowner[] = [];
  const skipped: Homeowner[] = [];
  for (const h of list) {
    if (isFubUnsubscribedHomeowner(h, index)) skipped.push(h);
    else kept.push(h);
  }
  return { kept, skipped };
}
