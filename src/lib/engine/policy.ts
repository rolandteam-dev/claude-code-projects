/**
 * Send policy shared by Ruuster: a default-off flag, a postal address, a
 * not-paused state, a 5-week warm-up, a weekly per-contact cap, and an
 * auto-pause when bounces reach 2% or complaints reach 0.1%.
 */
import { pacificParts } from "@/lib/homeowners/sellerBacklog";
import { readPostalAddress } from "./postal";

/** Daily caps for warm-up weeks 1–5. After week 5 the last cap stays in force. */
export const DEFAULT_WARMUP_DAILY_CAPS = [50, 100, 250, 500, 1000] as const;
const CAP_CEILING = 10_000;
const WEEK_MS = 7 * 86_400_000;

export type WarmupPhase = "parked" | "warmup" | "steady";

function num(raw: string | undefined, fallback: number, min: number, max: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function utcDayNumber(iso: string): number {
  const [y, m, d] = iso.split("-").map(Number);
  return Math.floor(Date.UTC(y, (m ?? 1) - 1, d ?? 1) / 86_400_000);
}

/** Five daily caps, or the defaults when the override is missing or unusable. */
export function readWarmupCaps(env: NodeJS.ProcessEnv = process.env): number[] {
  const raw = (env.RUUSTER_WARMUP_CAPS ?? "").trim();
  if (!raw) return [...DEFAULT_WARMUP_DAILY_CAPS];
  const parts = raw.split(",").map((part) => Number(part.trim()));
  if (parts.length !== 5 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > CAP_CEILING)) {
    return [...DEFAULT_WARMUP_DAILY_CAPS];
  }
  return parts;
}

export function readPauseConfig(env: NodeJS.ProcessEnv = process.env): {
  bouncePause: number;
  complaintPause: number;
  bounceMinSent: number;
} {
  return {
    bouncePause: num(env.RUUSTER_BOUNCE_PAUSE, 0.02, 0, 1),
    complaintPause: num(env.RUUSTER_COMPLAINT_PAUSE, 0.001, 0, 1),
    bounceMinSent: Math.trunc(num(env.RUUSTER_PAUSE_MIN_SENT, 50, 1, 100_000)),
  };
}

export function weeklyContactCap(env: NodeJS.ProcessEnv = process.env): number {
  return Math.trunc(num(env.RUUSTER_WEEKLY_CONTACT_CAP, 1, 0, 20));
}

/**
 * How many sends are allowed today. With no start date the schedule stays
 * parked on the week-1 cap so a missing date cannot jump to the steady rate.
 */
export function warmupDailyCap(now: Date, env: NodeJS.ProcessEnv = process.env): {
  cap: number;
  week: number;
  phase: WarmupPhase;
} {
  const caps = readWarmupCaps(env);
  const start = (env.RUUSTER_WARMUP_START_DATE ?? "").trim();
  const steadyText = (env.RUUSTER_STEADY_DAILY_CAP ?? "").trim();
  const steadyRaw = steadyText === "" ? Number.NaN : Number(steadyText);
  const steady =
    Number.isInteger(steadyRaw) && steadyRaw >= 0 && steadyRaw <= CAP_CEILING ? steadyRaw : caps[caps.length - 1];

  if (!/^\d{4}-\d{2}-\d{2}$/.test(start)) {
    return { cap: caps[0], week: 0, phase: "parked" };
  }
  const delta = utcDayNumber(pacificParts(now).day) - utcDayNumber(start);
  const week = Math.max(0, Math.floor(delta / 7));
  if (week >= caps.length) return { cap: steady, week, phase: "steady" };
  return { cap: caps[week], week, phase: "warmup" };
}

/**
 * Auto-pause once the bounce rate reaches the threshold (default 2%) after a
 * minimum sample, or the complaint rate reaches its threshold (default 0.1%).
 * One complaint reaches 0.1% until volume is large, so complaints pause immediately.
 */
export function deliverabilityPauseReason(
  stats: { sent: number; bounces: number; complaints: number },
  cfg: { bouncePause: number; complaintPause: number; bounceMinSent: number } = readPauseConfig(),
): string | null {
  const sent = stats.sent;
  if (!Number.isFinite(sent) || sent <= 0) return null;
  if (stats.complaints > 0) {
    const complaintRate = stats.complaints / sent;
    if (complaintRate >= cfg.complaintPause) {
      return `complaint rate ${(complaintRate * 100).toFixed(2)}% reached ${(cfg.complaintPause * 100).toFixed(2)}%`;
    }
  }
  if (sent >= cfg.bounceMinSent) {
    const bounceRate = stats.bounces / sent;
    if (bounceRate >= cfg.bouncePause) {
      return `bounce rate ${(bounceRate * 100).toFixed(2)}% reached ${(cfg.bouncePause * 100).toFixed(2)}%`;
    }
  }
  return null;
}

/** True when this contact is still under the rolling 7-day cap. */
export function withinWeeklyContactCap(sentAt: readonly Date[], now: Date, cap: number): boolean {
  if (!Number.isFinite(cap) || cap <= 0) return false;
  const end = now.getTime();
  const cutoff = end - WEEK_MS;
  let count = 0;
  for (const sent of sentAt) {
    const at = sent.getTime();
    if (Number.isFinite(at) && at > cutoff && at <= end) count += 1;
  }
  return count < cap;
}

export type GateCode =
  | "flag-off"
  | "manual-pause"
  | "deliverability-pause"
  | "no-postal-address"
  | "exclusions-not-configured";

export type GateDecision = { ok: true } | { ok: false; code: GateCode; reason: string };

/**
 * The send gate. RUUSTER_SEND_ENABLED must be exactly "true". A postal
 * address must be set. The exclusion list must contain at least one address
 * (an empty list would mail people who may already be on AgentLoft or Ylopo).
 * A manual pause or a deliverability pause keeps it shut.
 */
export function evaluateSendGate(args: {
  env?: NodeJS.ProcessEnv;
  stats?: { sent: number; bounces: number; complaints: number };
  exclusionsPopulated: boolean;
}): GateDecision {
  const env = args.env ?? process.env;
  if (env.RUUSTER_SEND_ENABLED !== "true") {
    return { ok: false, code: "flag-off", reason: 'sending is off until RUUSTER_SEND_ENABLED is "true"' };
  }
  if (env.RUUSTER_SEND_PAUSED === "true") {
    return { ok: false, code: "manual-pause", reason: "RUUSTER_SEND_PAUSED is true" };
  }
  const pause = deliverabilityPauseReason(args.stats ?? { sent: 0, bounces: 0, complaints: 0 }, readPauseConfig(env));
  if (pause) return { ok: false, code: "deliverability-pause", reason: pause };
  if (!readPostalAddress(env)) {
    return {
      ok: false,
      code: "no-postal-address",
      reason: "no postal address configured — set POSTAL_ADDRESS or HOMEOWNER_POSTAL_ADDRESS",
    };
  }
  if (!args.exclusionsPopulated) {
    return {
      ok: false,
      code: "exclusions-not-configured",
      reason: "exclusion list is empty or unset — set RUUSTER_EXCLUSION_EMAILS or RUUSTER_EXCLUSION_FILE",
    };
  }
  return { ok: true };
}
