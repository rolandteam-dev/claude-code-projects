/**
 * Reputation-safe seller backlog drip. Separate from the new-lead daily cap
 * (SELLER_AUTO_DAILY_CAP): this budget only covers existing Seller-tagged
 * contacts. Scheduled sends stay off until SELLER_BACKLOG_ENABLED === "true".
 *
 * The daily number starts at SELLER_BACKLOG_START_PER_DAY (default 25) and
 * grows by SELLER_BACKLOG_WEEKLY_GROWTH (default 25%) each week after
 * SELLER_BACKLOG_START_DATE, capped at SELLER_BACKLOG_MAX_PER_DAY (default 100).
 * With no start date the rate stays at the start value. Each hour inside
 * Pacific business hours (default 9–17) may send only that hour's slice, so a
 * late or retried run cannot dump the whole day at once.
 */
export type BacklogConfig = {
  enabled: boolean;
  startPerDay: number;
  maxPerDay: number;
  weeklyGrowth: number;
  /** Pacific YYYY-MM-DD. Null keeps the ramp parked on the start rate. */
  startDate: string | null;
  startHour: number;
  endHour: number;
  bouncePause: number;
  complaintPause: number;
  pauseWindowDays: number;
  pauseMinSent: number;
  skipStages: string[];
};

export type BacklogLane = "new" | "backlog";

function num(raw: string | undefined, fallback: number, min: number, max: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function readBacklogConfig(env: NodeJS.ProcessEnv = process.env): BacklogConfig {
  const startPerDay = Math.trunc(num(env.SELLER_BACKLOG_START_PER_DAY, 25, 0, 1000));
  let maxPerDay = Math.trunc(num(env.SELLER_BACKLOG_MAX_PER_DAY, 100, 0, 1000));
  if (maxPerDay < startPerDay) maxPerDay = startPerDay;
  const startDateRaw = (env.SELLER_BACKLOG_START_DATE ?? "").trim();
  const hours = (env.SELLER_BACKLOG_HOURS ?? "9-17").trim();
  const match = /^(\d{1,2})\s*-\s*(\d{1,2})$/.exec(hours);
  let startHour = 9;
  let endHour = 17;
  if (match) {
    const a = Number(match[1]);
    const b = Number(match[2]);
    if (a >= 0 && b <= 24 && a < b) {
      startHour = a;
      endHour = b;
    }
  }
  return {
    enabled: env.SELLER_BACKLOG_ENABLED === "true",
    startPerDay,
    maxPerDay,
    weeklyGrowth: num(env.SELLER_BACKLOG_WEEKLY_GROWTH, 1.25, 1, 2),
    startDate: /^\d{4}-\d{2}-\d{2}$/.test(startDateRaw) ? startDateRaw : null,
    startHour,
    endHour,
    bouncePause: num(env.SELLER_BACKLOG_BOUNCE_PAUSE, 0.02, 0, 1),
    complaintPause: num(env.SELLER_BACKLOG_COMPLAINT_PAUSE, 0.001, 0, 1),
    pauseWindowDays: Math.trunc(num(env.SELLER_BACKLOG_PAUSE_WINDOW_DAYS, 7, 1, 90)),
    pauseMinSent: Math.trunc(num(env.SELLER_BACKLOG_PAUSE_MIN_SENT, 20, 1, 100_000)),
    skipStages: (env.SELLER_BACKLOG_SKIP_STAGES ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  };
}

/** Calendar day (YYYY-MM-DD) and hour (0–23) in America/Los_Angeles. */
export function pacificParts(d: Date = new Date()): { day: string; hour: number } {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  });
  const bag: Record<string, string> = {};
  for (const p of fmt.formatToParts(d)) bag[p.type] = p.value;
  let hour = Number(bag.hour);
  if (!Number.isFinite(hour) || hour === 24) hour = 0;
  return { day: `${bag.year}-${bag.month}-${bag.day}`, hour };
}

function utcDayNumber(iso: string): number {
  const [y, m, d] = iso.split("-").map(Number);
  return Math.floor(Date.UTC(y, (m ?? 1) - 1, d ?? 1) / 86_400_000);
}

/**
 * Scheduled runs and admin sends stay off until the flag is exactly on.
 * An admin dry run is the only path that may look at Follow Up Boss while off,
 * and it never sends.
 */
export function backlogMode(
  cfg: { enabled: boolean },
  opts: { admin: boolean; dryRun: boolean },
): "off" | "run" {
  if (!cfg.enabled && !(opts.admin && opts.dryRun)) return "off";
  return "run";
}

/** How many backlog reports are allowed today, and which ramp week that is. */
export function backlogDailyBudget(now: Date, cfg: BacklogConfig): { budget: number; week: number } {
  let week = 0;
  if (cfg.startDate) {
    const delta = utcDayNumber(pacificParts(now).day) - utcDayNumber(cfg.startDate);
    week = Math.max(0, Math.floor(delta / 7));
  }
  const grown = cfg.startPerDay * Math.pow(cfg.weeklyGrowth, week);
  const budget = Math.min(cfg.maxPerDay, Math.max(0, Math.round(grown)));
  return { budget, week };
}

/**
 * How many backlog sends this run may make. Outside business hours, or once
 * this hour's slice is already used, the answer is 0. A missed earlier hour
 * is not dumped into the current one — the per-tick cap is one slice.
 */
export function backlogTickLimit(args: {
  now: Date;
  dailyBudget: number;
  alreadySent: number;
  startHour: number;
  endHour: number;
}): { send: number; reason: "outside-hours" | "budget-spent" | "ok" } {
  const budget = Math.max(0, Math.trunc(args.dailyBudget));
  const already = Math.max(0, Math.trunc(args.alreadySent));
  if (budget <= 0 || already >= budget) return { send: 0, reason: "budget-spent" };
  const hour = pacificParts(args.now).hour;
  if (hour < args.startHour || hour >= args.endHour) return { send: 0, reason: "outside-hours" };
  const slots = args.endHour - args.startHour;
  const index = hour - args.startHour;
  const allowed = Math.floor((budget * (index + 1)) / slots);
  const cap = Math.max(1, Math.ceil(budget / slots));
  const send = Math.min(Math.max(0, allowed - already), cap);
  return { send, reason: send === 0 ? "budget-spent" : "ok" };
}

/**
 * Auto-pause when the rolling send window's hard-bounce rate exceeds ~2% or
 * its complaint rate exceeds ~0.1%. Rates at or under the threshold stay on.
 * Below `pauseMinSent` there is not enough evidence to pause.
 */
export function backlogPauseReason(
  stats: { sent: number; bounces: number; complaints: number },
  cfg: { bouncePause: number; complaintPause: number; pauseMinSent: number },
): string | null {
  const sent = stats.sent;
  if (sent < cfg.pauseMinSent || sent <= 0) return null;
  const bounceRate = stats.bounces / sent;
  if (bounceRate > cfg.bouncePause) {
    return `bounce rate ${(bounceRate * 100).toFixed(2)}% exceeds ${(cfg.bouncePause * 100).toFixed(2)}%`;
  }
  const complaintRate = stats.complaints / sent;
  if (complaintRate > cfg.complaintPause) {
    return `complaint rate ${(complaintRate * 100).toFixed(2)}% exceeds ${(cfg.complaintPause * 100).toFixed(2)}%`;
  }
  return null;
}

const ROLE_LOCALS = new Set([
  "info",
  "admin",
  "administrator",
  "sales",
  "support",
  "office",
  "noreply",
  "no-reply",
  "no.reply",
  "webmaster",
  "postmaster",
  "abuse",
  "marketing",
  "hello",
  "contact",
  "team",
  "newsletter",
  "mailer-daemon",
  "donotreply",
  "do-not-reply",
  "notifications",
]);

const DISPOSABLE_DOMAINS = [
  "mailinator.com",
  "guerrillamail.com",
  "guerrillamail.net",
  "guerrillamail.org",
  "10minutemail.com",
  "tempmail.com",
  "yopmail.com",
  "trashmail.com",
  "sharklasers.com",
  "dispostable.com",
  "getnada.com",
  "maildrop.cc",
  "fakeinbox.com",
  "throwawaymail.com",
  "temp-mail.org",
  "mailnesia.com",
  "trashmail.de",
  "spam4.me",
  "guerrillamailblock.com",
];

const BAD_STATUS = /^(invalid|bounced|unsubscribed|complained|abuse)$/i;

/** Null when the address is fine to mail. Role and disposable checks are backlog-only. */
export function backlogEmailBlockReason(email: string, status?: string | null): string | null {
  const raw = (email ?? "").trim();
  const lower = raw.toLowerCase();
  if (!raw || (raw.match(/@/g) ?? []).length !== 1 || /\s/.test(raw)) return "invalid email";
  const at = lower.indexOf("@");
  const localFull = lower.slice(0, at);
  const host = lower.slice(at + 1);
  if (!localFull || !host.includes(".") || host.startsWith(".") || host.endsWith(".")) return "invalid email";
  const local = localFull.split("+")[0];
  if (ROLE_LOCALS.has(local)) return "role address";
  if (lower.endsWith("@notvalidemail.com") || lower.startsWith("noemail-")) return "invalid email";
  if (DISPOSABLE_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`))) return "disposable domain";
  if (status && BAD_STATUS.test(status.trim())) return "bad email status";
  return null;
}

/** Empty skip list means every stage is eligible. Match is case-insensitive. */
export function backlogStageBlockReason(stage: string | null | undefined, skipStages: string[]): string | null {
  const name = (stage ?? "").trim().toLowerCase();
  if (!name || skipStages.length === 0) return null;
  const hit = skipStages.some((s) => s.trim().toLowerCase() === name);
  return hit ? `skipped stage (${(stage ?? "").trim()})` : null;
}

type LaneStore = {
  claimSellerSend(limit: number): Promise<boolean>;
  claimSellerBacklogSend(limit: number): Promise<boolean>;
  releaseSellerSend(): Promise<void>;
  releaseSellerBacklogSend(): Promise<void>;
};

/** New-lead sends and backlog sends draw from different daily counters. */
export async function claimSellerLane(store: LaneStore, lane: BacklogLane, limit: number): Promise<boolean> {
  if (lane === "backlog") return store.claimSellerBacklogSend(limit);
  return store.claimSellerSend(limit);
}

export async function releaseSellerLane(store: LaneStore, lane: BacklogLane): Promise<void> {
  if (lane === "backlog") return store.releaseSellerBacklogSend();
  return store.releaseSellerSend();
}
