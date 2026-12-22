/**
 * Never-sunsetting Ruuster cadence.
 *
 * Cold contacts who have not clicked a listing get an email every 14 days.
 * A listing or search click steps that contact to every 7 days. Sending stops
 * only on unsubscribe, bounce, complaint, pause, or an AgentLoft/Ylopo exclusion.
 */
export const COLD_CADENCE_DAYS = 14;
export const CLICKED_CADENCE_DAYS = 7;

export function cadenceDays(clickedListing: boolean): number {
  return clickedListing ? CLICKED_CADENCE_DAYS : COLD_CADENCE_DAYS;
}

export function isDue(lastSentAt: Date | null | undefined, clickedListing: boolean, now: Date): boolean {
  if (!lastSentAt) return true;
  const wait = cadenceDays(clickedListing) * 86_400_000;
  return now.getTime() - lastSentAt.getTime() >= wait;
}

export function nextCadenceAfterClick(action: string): boolean {
  return action === "listing" || action === "search";
}
