/**
 * Two gates a sweep must pass on top of the warn-first interlock. Pure: no I/O.
 *
 *   1. DNC exemption (Mike, 28 Nov 2026, rules.dncSweepExemption): a lead tagged as on a
 *      Do Not Call registry that has gone more than N days (30) without an agent touch is
 *      never swept — "one call per month". It is still nudged and still reported.
 *   2. Warning grace (rules.minDaysWarnedBeforeSweep): at least 3 days (2 for Hot Leads)
 *      between the warning stamp and the sweep, as docs/battr-rules.md §3a has always said.
 *      The interlock alone only checks that a stamp exists.
 */
import { ptDate, lower } from "./classify.mjs";

/** True when the lead carries a DNC-family tag and has been quiet more than the configured days. */
export function isDncSweepExempt(record, rules) {
  const cfg = rules?.dncSweepExemption;
  if (!cfg || cfg.enabled === false) return false;
  const tags = new Set((record?.tags ?? []).map(lower));
  if (!(cfg.tags ?? []).some((t) => tags.has(lower(t)))) return false;
  const days = record?.daysSinceTouch;
  // Never touched reads as infinitely quiet.
  return days === undefined || days === null || !Number.isFinite(days) ? true : days > (cfg.minDaysSinceTouch ?? 30);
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
