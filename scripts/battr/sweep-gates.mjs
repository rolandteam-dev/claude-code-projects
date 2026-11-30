/**
 * Two gates a sweep must pass on top of the warn-first interlock, plus the DNC
 * pond override. Pure: no I/O.
 *
 *   1. DNC (Mike, 30 Nov 2026, rules.dncSweepsToPond / dncSweepPond): a lead tagged
 *      as on a Do Not Call registry is swept to Missed Opportunities, not skipped
 *      and not routed by age to Money Time or Shark Tank. Tags stay on the lead.
 *      The earlier exemption (28 Nov, "one call a month, never swept") is still
 *      available: isDncSweepExempt is true only when dncSweepsToPond is off.
 *   2. Warning grace (rules.minDaysWarnedBeforeSweep): at least 3 days (2 for Hot Leads)
 *      between the warning stamp and the sweep, as docs/battr-rules.md §3a has always said.
 *      The interlock alone only checks that a stamp exists.
 */
import { ptDate, lower } from "./classify.mjs";
import { isDayAllowed } from "./schedule.mjs";

/** True when the lead carries one of the configured DNC-registry tags (case-insensitive). */
export function hasDncTag(record, rules) {
  const cfg = rules?.dncSweepExemption;
  const tags = new Set((record?.tags ?? []).map(lower));
  return (cfg?.tags ?? []).some((t) => tags.has(lower(t)));
}

/**
 * True when the lead would have been skipped under the 28 Nov exemption.
 * Returns false when `rules.dncSweepsToPond` is on — those leads go to
 * `rules.dncSweepPond` instead of being held back.
 */
export function isDncSweepExempt(record, rules) {
  if (rules?.dncSweepsToPond && rules?.dncSweepPond) return false;
  const cfg = rules?.dncSweepExemption;
  if (!cfg || cfg.enabled === false) return false;
  if (!hasDncTag(record, rules)) return false;
  const days = record?.daysSinceTouch;
  // Never touched reads as infinitely quiet.
  return days === undefined || days === null || !Number.isFinite(days) ? true : days > (cfg.minDaysSinceTouch ?? 30);
}

/** Pond name a DNC-tagged lead is swept to, or null when the override is off or the lead is not DNC. */
export function dncSweepPondName(record, rules) {
  if (!rules?.dncSweepsToPond || !rules?.dncSweepPond) return null;
  return hasDncTag(record, rules) ? rules.dncSweepPond : null;
}

/** Whole Pacific calendar days from the warning stamp to the audit day; null without a readable stamp. */
export function daysSinceWarned(stamp, auditDay = new Date()) {
  const s = String(stamp ?? "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const a = ptDate(auditDay);
  const toUtc = (d) => Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10)));
  return Math.round((toUtc(a) - toUtc(s)) / 86_400_000);
}

/** Days of grace this lead needs between warning and sweep (the shortest of its lists' overrides). */
export function graceDaysFor(record, rules) {
  const base = Number(rules?.minDaysWarnedBeforeSweep ?? 0);
  const byList = rules?.minDaysWarnedBeforeSweepByList ?? {};
  const overrides = (record?.source_list_ids ?? []).map((id) => byList[id]).filter((n) => Number.isFinite(n));
  return overrides.length ? Math.min(...overrides) : base;
}

/**
 * Null when the lead may be swept as far as the grace goes; otherwise the hold reason.
 * A stamp that cannot be read is left to the warn-first interlock (it is not this gate's call).
 */
export function warningGraceHold(record, stamp, rules, auditDay = new Date()) {
  const need = graceDaysFor(record, rules);
  if (!need) return null;
  const days = daysSinceWarned(stamp, auditDay);
  if (days === null) return null;
  return days < need ? `warned ${days} day${days === 1 ? "" : "s"} ago — sweeps wait at least ${need} days after the warning` : null;
}

/** YYYY-MM-DD plus N Pacific calendar days (N may be 0). */
export function addCalendarDays(ymd, n) {
  const s = String(ymd ?? "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const t = Date.UTC(Number(s.slice(0, 4)), Number(s.slice(5, 7)) - 1, Number(s.slice(8, 10)) + Number(n));
  return new Date(t).toISOString().slice(0, 10);
}

/**
 * The first day on or after `ymd` that the sweep day filter allows (Tue–Fri
 * under the live "Weekdays Excluding Monday" rule).
 */
export function nextAllowedSweepDay(ymd, rules) {
  const start = addCalendarDays(ymd, 0);
  if (!start) return null;
  const filter = rules?.sweepDayFilter;
  const tz = rules?.timezone || "America/Los_Angeles";
  let day = start;
  for (let i = 0; i < 14; i++) {
    // Noon UTC is morning in Pacific time, so the weekday is the calendar date's.
    if (isDayAllowed(filter, new Date(`${day}T12:00:00Z`), tz)) return day;
    day = addCalendarDays(day, 1);
  }
  return day;
}

/**
 * The first Pacific audit day this lead may actually be swept (YYYY-MM-DD).
 *
 * That is the later of: the warning stamp plus the grace (3 days, 2 for Hot
 * Leads), the sweep start date, and the audit day — then rolled forward to the
 * next allowed sweep day. December 1 is only named when it is genuinely that
 * day, not because it is the launch date.
 *
 * Null when sweeping is paused (a start date out past this year), or when there
 * is no stamp, no audit day and no start date to name a night from.
 */
export function earliestSweepDate(record, stamp, rules, { auditDay, sweepsStartOn } = {}) {
  const asDay = (d) => {
    if (!d) return null;
    if (typeof d === "string") {
      const s = d.slice(0, 10);
      return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
    }
    if (d instanceof Date && !Number.isNaN(d.getTime())) return ptDate(d);
    return null;
  };

  const startRaw = asDay(sweepsStartOn);
  if (startRaw && startRaw > "2026-12-31") return null; // paused — do not name a date
  const start = startRaw && startRaw <= "2026-12-31" ? startRaw : null;
  const stampDay = asDay(stamp);
  const audit = asDay(auditDay);
  const need = graceDaysFor(record, rules);

  // Eligible the first day daysSinceWarned >= grace, i.e. stamp + grace days.
  // A neglected lead in tonight's email with no stamp was typically just
  // flagged tonight, so the audit day stands in for the warning.
  let day = stampDay ? addCalendarDays(stampDay, need) : audit ? addCalendarDays(audit, need) : null;
  if (start && (!day || day < start)) day = start;
  if (audit && (!day || day < audit)) day = audit;
  if (!day) return null;
  return nextAllowedSweepDay(day, rules);
}
