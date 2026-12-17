/**
 * High-intent seller signals for the Segment Watch email.
 *
 * The actions themselves are decided here. Persistence (intentLog) and the
 * email (reports/highIntent) only carry these shapes. Person order is the
 * decaying score in intentScore.ts. intentRank only orders the actions
 * listed on one row.
 */
import { eventForLeadTags } from "@/lib/grokbot";
import { pacificDay } from "@/lib/homeowners/store";

/** Display order for the actions on one row. Person ranking is the score. */
export const INTENT_ACTIONS = [
  "list_with_us",
  "cash_offer",
  "requested_cma",
  "equity_calculator",
  "home_value_request",
  "repeat_viewer",
] as const;

export type IntentAction = (typeof INTENT_ACTIONS)[number];

/** Where the ask was submitted. Repeat viewer is always the dashboard. Fello is a Follow Up Boss seller inquiry. */
export type IntentChannel = "dashboard" | "form" | "page" | "signup" | "fello";

const RANK: Record<IntentAction, number> = {
  list_with_us: 0,
  cash_offer: 1,
  requested_cma: 2,
  equity_calculator: 3,
  home_value_request: 4,
  repeat_viewer: 5,
};

export function intentRank(action: IntentAction): number {
  return RANK[action];
}

/**
 * Map a `/api/lead` tag list onto a high-intent action.
 * Buyer, financing, and Update Home Facts are not seller intent here.
 * List With Us wins when several hot tags arrive together — same order as
 * `eventForLeadTags`.
 */
export function intentFromLeadTags(tags: string[]): IntentAction | null {
  const event = eventForLeadTags(tags);
  if (event === "list_with_us") return "list_with_us";
  if (event === "cash_offer_dashboard") return "cash_offer";
  if (event === "requested_cma") return "requested_cma";
  if (event === "equity_calculator") return "equity_calculator";
  return null;
}

export function intentLabel(action: IntentAction, channel?: string): string {
  switch (action) {
    case "list_with_us":
      return "List With Us";
    case "cash_offer":
      return channel === "form" ? "Cash offer (form)" : "Cash offer";
    case "requested_cma":
      return "Requested CMA";
    case "equity_calculator":
      return "Equity calculator";
    case "home_value_request":
      return "Home value request";
    case "repeat_viewer":
      return "Repeat viewer";
    default:
      return action;
  }
}

/** One person per run. Email first so two homeowner rows for the same inbox collapse. */
export function intentGroupKey(who: { email?: string; token?: string; fubPersonId?: string; phone?: string }): string {
  const email = who.email?.trim().toLowerCase();
  if (email) return `e:${email}`;
  const token = who.token?.trim();
  if (token) return `t:${token}`;
  const fub = who.fubPersonId?.trim();
  if (fub) return `f:${fub}`;
  const phone = (who.phone ?? "").replace(/\D/g, "");
  if (phone.length >= 10) return `p:${phone.slice(-10)}`;
  return "";
}

/**
 * Same action for the same person on the same Pacific day is one event, so a
 * double-click is not two rows and the next morning does not repeat it once
 * `report_seen` has the key.
 */
export function intentDedupeKey(action: IntentAction, groupKey: string, channel: string, occurredAt: string): string {
  const day = pacificDay(new Date(occurredAt));
  return `${action}:${channel || "-"}:${groupKey}:${day}`;
}

/** Repeat-viewer identity is the UTC day the dashboard route already uses. */
export function repeatViewerDedupeKey(groupKey: string, utcDay: string): string {
  return `repeat_viewer:dashboard:${groupKey}:${utcDay}`;
}

const DAY_MS = 86_400_000;

/**
 * Days a homeowner's stored views crossed "repeat viewer".
 *
 * Matches `/api/dashboard/view`: distinct UTC days (the first 10 characters of
 * the stored timestamp) inside a rolling 7×24h window. The route posts the
 * Follow Up Boss event when that count is exactly 3. We report the day the
 * count *becomes* 3. A following day that is still exactly 3, because an older
 * day aged out of the window, is the same episode and is not a new action.
 */
export function repeatViewerCrossings(views: string[] | undefined): { at: string; day: string }[] {
  const parsed = (views ?? [])
    .map((raw) => ({ raw, t: Date.parse(raw) }))
    .filter((v) => Number.isFinite(v.t) && v.raw.length >= 10)
    .sort((a, b) => a.t - b.t || a.raw.localeCompare(b.raw));
  const firstOfDay: { raw: string; t: number; day: string }[] = [];
  const seen = new Set<string>();
  for (const view of parsed) {
    const day = view.raw.slice(0, 10);
    if (seen.has(day)) continue;
    seen.add(day);
    firstOfDay.push({ raw: view.raw, t: view.t, day });
  }
  const crossings: { at: string; day: string }[] = [];
  let previousCount = 0;
  for (const view of firstOfDay) {
    const cutoff = view.t - 7 * DAY_MS;
    const days = new Set<string>();
    for (const other of firstOfDay) {
      if (other.t < cutoff || other.t > view.t) continue;
      days.add(other.day);
    }
    if (days.size === 3 && previousCount !== 3) crossings.push({ at: view.raw, day: view.day });
    previousCount = days.size;
  }
  return crossings;
}

/** Pacific clock time for the email. Date-only stamps stay a date — no invented hour. */
export function formatIntentWhen(iso: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) {
    const [y, m, d] = iso.split("-").map(Number);
    const label = new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-US", {
      timeZone: "UTC",
      month: "short",
      day: "numeric",
      year: "numeric",
    });
    return `${label} PT`;
  }
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return iso;
  const label = new Date(t).toLocaleString("en-US", {
    timeZone: "America/Los_Angeles",
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
  return `${label} PT`;
}

export function formatIntentAddress(who: {
  address?: string;
  city?: string;
  state?: string;
  zip?: string;
}): string {
  const street = (who.address ?? "").trim();
  const region = [who.state, who.zip].filter(Boolean).join(" ").trim();
  const cityLine = [who.city, region].filter(Boolean).join(", ").trim();
  if (!street) return cityLine;
  if (!cityLine) return street;
  if (street.toLowerCase().includes(cityLine.toLowerCase())) return street;
  return `${street}, ${cityLine}`;
}
