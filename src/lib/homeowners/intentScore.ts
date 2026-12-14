/**
 * Decaying score for high-intent sellers.
 *
 * Who appears in the email is still the report window plus report_seen.
 * This module only ranks those people. Every distinct homeowner_intent_events
 * row and every repeat-viewer crossing counts, including ones outside the
 * window and ones the email has already sent.
 */
import {
  formatIntentWhen,
  intentLabel,
  type IntentAction,
} from "@/lib/homeowners/intent";

/**
 * Starting points for one fresh action. Each distinct event contributes
 * weight * 0.5^(age_days / half_life).
 *
 * TODO: calibrate these weights against contacts who actually listed. Once
 * enough homeowner_intent_events overlap MLS listings, fit the weights to who
 * listed and who did not, and replace this prior.
 */
export const INTENT_SCORE_WEIGHTS: Record<IntentAction, number> = {
  list_with_us: 100,
  cash_offer: 100,
  requested_cma: 60,
  equity_calculator: 35,
  home_value_request: 35,
  repeat_viewer: 15,
};

/**
 * Repeat-viewer points, after decay, stop here. One under a fresh List With Us,
 * so dashboard views alone cannot outrank a contact who asked to list today.
 * A List With Us that has decayed can fall below this cap; that is the half-life.
 */
export const REPEAT_VIEWER_SCORE_CAP = INTENT_SCORE_WEIGHTS.list_with_us - 1;

export const DEFAULT_INTENT_SCORE_HALF_LIFE_DAYS = 30;

/** Short names for the email reason line. Action rows keep intentLabel. */
const REASON_LABEL: Record<IntentAction, string> = {
  list_with_us: "List With Us",
  cash_offer: "Cash offer",
  requested_cma: "CMA",
  equity_calculator: "Equity calculator",
  home_value_request: "Home value request",
  repeat_viewer: "Repeat viewer",
};

export type IntentSignal = {
  action: IntentAction;
  channel?: string;
  occurredAt: string;
  dedupeKey: string;
};

export type IntentScoreLine = {
  dedupeKey: string;
  action: IntentAction;
  /** Channel-specific label, same words as the email's action lines. */
  label: string;
  at: string;
  when: string;
  ageDays: number;
  ageLabel: string;
  weight: number;
  /** Decayed points before the repeat-viewer cap. */
  points: number;
};

export type IntentScore = {
  /** Raw total after the repeat-viewer cap. Sort on this, not the rounded value. */
  score: number;
  rounded: number;
  /** "Score 142: Cash offer (2d ago) + 3 other actions" */
  reason: string;
  breakdown: IntentScoreLine[];
  /** Uncapped sum of decayed repeat-viewer points. */
  repeatViewerPoints: number;
  repeatViewerCapped: boolean;
};

/**
 * Half-life in days. Blank, non-numeric, and non-positive values fall back to 30.
 * Pass `raw` in tests; omit it to read INTENT_SCORE_HALF_LIFE_DAYS.
 */
export function readIntentScoreHalfLifeDays(
  raw: string | undefined = process.env.INTENT_SCORE_HALF_LIFE_DAYS,
): number {
  const text = (raw ?? "").trim();
  if (!text) return DEFAULT_INTENT_SCORE_HALF_LIFE_DAYS;
  const n = Number(text);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_INTENT_SCORE_HALF_LIFE_DAYS;
  return n;
}

export function intentAgeLabel(ageDays: number): string {
  const days = Math.round(ageDays);
  if (!Number.isFinite(days) || days <= 0) return "today";
  return `${days}d ago`;
}

function resolveHalfLife(explicit: number | undefined): number {
  if (explicit != null && Number.isFinite(explicit) && explicit > 0) return explicit;
  return readIntentScoreHalfLifeDays();
}

function distinctSignals(signals: IntentSignal[]): IntentSignal[] {
  const byKey = new Map<string, IntentSignal>();
  for (const signal of signals) {
    const key = signal.dedupeKey.trim();
    if (!key) continue;
    const at = Date.parse(signal.occurredAt);
    if (!Number.isFinite(at)) continue;
    const prev = byKey.get(key);
    if (!prev || at > Date.parse(prev.occurredAt)) byKey.set(key, signal);
  }
  return [...byKey.values()];
}

/**
 * Sum of weight * 0.5^(age_days / half_life) over each distinct signal.
 * Repeat-viewer points are capped so views alone stay under one fresh List With Us.
 */
export function scoreIntentSignals(
  signals: IntentSignal[],
  opts?: { now?: Date; halfLifeDays?: number },
): IntentScore {
  const nowMs = (opts?.now ?? new Date()).getTime();
  const halfLife = resolveHalfLife(opts?.halfLifeDays);
  const lines: IntentScoreLine[] = [];
  for (const signal of distinctSignals(signals)) {
    const atMs = Date.parse(signal.occurredAt);
    const ageDays = Math.max(0, (nowMs - atMs) / 86_400_000);
    const weight = INTENT_SCORE_WEIGHTS[signal.action];
    const points = weight * 0.5 ** (ageDays / halfLife);
    lines.push({
      dedupeKey: signal.dedupeKey,
      action: signal.action,
      label: intentLabel(signal.action, signal.channel),
      at: signal.occurredAt,
      when: formatIntentWhen(signal.occurredAt),
      ageDays,
      ageLabel: intentAgeLabel(ageDays),
      weight,
      points,
    });
  }
  lines.sort((a, b) => b.points - a.points || Date.parse(b.at) - Date.parse(a.at));

  let repeatViewerPoints = 0;
  let otherPoints = 0;
  for (const line of lines) {
    if (line.action === "repeat_viewer") repeatViewerPoints += line.points;
    else otherPoints += line.points;
  }
  const repeatApplied = Math.min(repeatViewerPoints, REPEAT_VIEWER_SCORE_CAP);
  const score = otherPoints + repeatApplied;
  const rounded = Math.round(score);
  const repeatViewerCapped = repeatApplied < repeatViewerPoints - 1e-6;

  if (!lines.length) {
    return {
      score: 0,
      rounded: 0,
      reason: "Score 0",
      breakdown: [],
      repeatViewerPoints: 0,
      repeatViewerCapped: false,
    };
  }

  const top = lines[0];
  const others = lines.length - 1;
  const extra =
    others <= 0 ? "" : others === 1 ? " + 1 other action" : ` + ${others} other actions`;
  const reason = `Score ${rounded}: ${REASON_LABEL[top.action]} (${top.ageLabel})${extra}`;
  return {
    score,
    rounded,
    reason,
    breakdown: lines,
    repeatViewerPoints,
    repeatViewerCapped,
  };
}
