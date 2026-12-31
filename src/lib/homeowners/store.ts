/**
 * Homeowner store — the data layer behind the Fello-style homeowner value
 * dashboards, automated value emails, and engagement tracking.
 *
 * Driver strategy (mirrors how the rest of the app treats external services):
 * this MVP ships an in-memory store seeded with demo records so the dashboard
 * renders and builds without any external dependency. A Postgres-backed driver
 * (Vercel Postgres / Neon) drops in behind this same async interface once
 * DATABASE_URL is provisioned — the pages and API routes call the interface,
 * not the driver, so nothing above this file changes.
 *
 * NOTE: the in-memory driver does not persist across serverless invocations —
 * it's for local dev, the build, and UI verification only. Production requires
 * the Postgres driver (next slice).
 */

import { isEligible } from "./eligibility";
import { storedZip } from "./zip";

export type EstimatePoint = {
  /** ISO date, e.g. "2026-07-01" */
  date: string;
  value: number;
  low?: number;
  high?: number;
};

/** One street from Follow Up Boss. Reports match every entry, not only the first. */
export type HomeownerAddress = {
  street: string;
  city: string;
  state: string;
  zip: string;
};

/** Light row for daily-report address matching. No estimates or view history. */
export type HomeownerMatchRow = {
  token: string;
  firstName: string;
  lastName: string;
  email: string;
  phone?: string;
  fubPersonId?: string;
  address: string;
  city: string;
  state: string;
  zip: string;
  addresses: HomeownerAddress[];
};

export type Homeowner = {
  id: string;
  /** opaque, unguessable token used in the dashboard URL */
  token: string;
  firstName: string;
  lastName: string;
  email: string;
  phone?: string;
  address: string;
  city: string;
  state: string;
  zip: string;
  /**
   * Every street on the Follow Up Boss contact. Empty on older rows and on
   * web-form ingests — matching then uses `address`. The first entry is copied
   * into address/city/state/zip and stays the dashboard home.
   */
  addresses?: HomeownerAddress[];
  beds?: number;
  baths?: number;
  sqft?: number;
  /** whether they still receive the automated value email */
  subscribed: boolean;
  /** where the record came from: "home-value", "fub", "manual", "import" */
  source: string;
  /** Follow Up Boss person id, when synced */
  fubPersonId?: string;
  createdAt: string;
  updatedAt: string;
  /** value estimate history, oldest → newest */
  estimates: EstimatePoint[];
  /** dashboard view timestamps (engagement signal) */
  views: string[];
  /** last automated value email send (ISO), if any */
  lastEmailedAt?: string;
  /** first automated email send (ISO), if any */
  firstEmailedAt?: string;
  /** total automated emails sent to this homeowner (accurate from when this was
   * added; older records may show fewer than were actually sent) */
  emailCount?: number;
  /** Explicit opt-in to ongoing marketing / value emails (captured on web forms).
   * `undefined` = unknown (legacy/imported → treated as an existing relationship,
   * still mailable); `false` = declined, and the value digest skips them. */
  emailConsent?: boolean;
  /** Explicit permission to call or text (captured on web forms). Informational
   * for agents / FUB; the app itself sends no SMS. */
  callTextConsent?: boolean;
  /** On the Do Not Call registry, or flagged email-only. When true the contact is
   * email-only — no calls or texts. Set by a DNC scrub, import, or admin. */
  dnc?: boolean;
};

/**
 * Homeowner fields the high-intent report needs. Estimates stay off this shape
 * so a daily scan never pulls valuation dollars into the email job.
 */
export type HomeownerIdentity = {
  token: string;
  firstName: string;
  lastName: string;
  email: string;
  phone?: string;
  address: string;
  city: string;
  state: string;
  zip: string;
  fubPersonId?: string;
  subscribed: boolean;
  views: string[];
};

/** Exact pipeline counts across the WHOLE database (not a sample). */
export type PipelineStats = {
  total: number;
  eligible: number;
  subscribed: number;
  /** eligible + subscribed + last email older than the interval (or never) — the real mailable-due set */
  dueNow: number;
  emailed7d: number;
};

export interface HomeownerStore {
  getByToken(token: string): Promise<Homeowner | null>;
  /** Most-recently-updated homeowners, optionally capped (for large databases). */
  list(limit?: number): Promise<Homeowner[]>;
  /**
   * Every homeowner, light columns only, for report matching. Includes
   * out-of-state rows. Pages the whole table — no "most recent N" cap.
   */
  listMatchRows(): Promise<HomeownerMatchRow[]>;
  /** Total tracked homeowners. */
  count(): Promise<number>;
  /** Exact pipeline aggregates over every record (light columns only). */
  pipelineStats(intervalDays: number): Promise<PipelineStats>;
  /** records whose last email is older than `intervalDays` (or never sent) and still subscribed, engaged contacts first; `limit` caps the working set */
  listDueForEmail(intervalDays: number, limit?: number): Promise<Homeowner[]>;
  /** Eligible homeowners (NV ZIP, valid email) that have no estimate yet — the re-value backfill target. */
  listNeedingValue(limit?: number): Promise<Homeowner[]>;
  /** Count of eligible homeowners with no estimate — for a backfill cost preview. */
  countNeedingValue(): Promise<number>;
  upsert(h: Homeowner): Promise<Homeowner>;
  /**
   * Bulk contact upsert for imports — preserves estimates/views on conflict.
   * Subscription is one-way: an incoming subscribed=false (FUB Unsubscribed
   * tag) unsubscribes the row; an incoming true never re-subscribes.
   */
  upsertContacts(records: Homeowner[]): Promise<void>;
  recordView(token: string, at?: string): Promise<void>;
  addEstimate(token: string, point: EstimatePoint): Promise<void>;
  /** Persist resolved property facts (beds/baths/sqft) — only provided values. */
  updateFacts(token: string, facts: { beds?: number; baths?: number; sqft?: number }): Promise<void>;
  markEmailed(token: string, at?: string): Promise<void>;
  unsubscribe(token: string): Promise<void>;
  /**
   * Mark every homeowner whose email matches (case-insensitively) as
   * unsubscribed, so the value digest and seller path stop mailing them. Used by
   * the Resend bounce/complaint webhook and the FUB suppression sync — neither
   * has a dashboard token, only the address that bounced or complained. Returns
   * how many rows were flipped (rows already unsubscribed are not counted).
   */
  suppressByEmail(email: string): Promise<{ matched: number }>;
  /** Admin: re-subscribe a contact — undo an unsubscribe or a bounce/complaint suppression. */
  resubscribe(token: string): Promise<void>;
  /**
   * Admin hard delete: remove the homeowner row AND remember the token on a
   * block-list so the automated Follow Up Boss import (weekly sync, 30-min poll,
   * real-time webhook — all via `upsertContacts`) never re-adds them. Deliberate
   * single writes (a person self-submitting their address on the site) are not
   * blocked, so a genuine fresh opt-in can still return.
   */
  deleteAndBlock(token: string): Promise<{ deleted: boolean }>;
  /** Mark homeowners whose phone (normalized to its last 10 digits) is in
   * `phones` as DNC. `apply:false` (default) counts matches without writing. */
  markDnc(phones: string[], opts?: { apply?: boolean }): Promise<{ matched: number; applied: number }>;
  /**
   * Atomically take one slot from today's (Pacific) seller-report send budget.
   * Returns false once `limit` slots are taken — the caller must not send.
   */
  claimSellerSend(limit: number): Promise<boolean>;
  /** Give back a slot claimed by claimSellerSend when the send did not happen. */
  releaseSellerSend(): Promise<void>;
  /**
   * Atomically claim the one-and-only seller-report send for a FUB person.
   * True for exactly one caller, ever — concurrent webhook/poll runs for the
   * same contact cannot both win, so nobody is mailed twice.
   */
  claimSellerPerson(personId: string): Promise<boolean>;
  /** Undo claimSellerPerson when the send did not happen, so it can be retried. */
  releaseSellerPerson(personId: string): Promise<void>;
  /**
   * Today's backlog-drip sends (Pacific day). A separate counter from
   * claimSellerSend, so the backlog cannot consume the new-lead cap.
   */
  sellerBacklogSentToday(): Promise<number>;
  /** Atomically take one slot from today's backlog budget. False once `limit` is spent. */
  claimSellerBacklogSend(limit: number): Promise<boolean>;
  /** Give back a backlog slot when the send did not happen. */
  releaseSellerBacklogSend(): Promise<void>;
  /**
   * Count one delivered, hard-bounced, or complained message for the backlog
   * auto-pause window. Best-effort — callers must not fail a send or webhook
   * when this throws.
   */
  recordEmailSignal(kind: "sent" | "bounce" | "complaint"): Promise<void>;
  /** Rolling Pacific-day totals for recordEmailSignal. `days` includes today. */
  emailSignalWindow(days: number): Promise<{ sent: number; bounces: number; complaints: number }>;
  /**
   * Atomically reserve one hot-engagement Follow Up Boss task for this
   * homeowner. True when no task was claimed inside `cooldownDays`; false when
   * one was, so a repeat dashboard view cannot stack tasks. Call
   * releaseEngagementTask if the Follow Up Boss write does not succeed.
   */
  claimEngagementTask(token: string, cooldownDays: number): Promise<boolean>;
  /** Drop a claim so the next view can retry after a failed task create. */
  releaseEngagementTask(token: string): Promise<void>;
  /**
   * Next Follow Up Boss user in the pond / unassigned rotation. `userIds` is
   * the ring, in order. One counter increment per call, so concurrent callers
   * take distinct slots. An empty list returns null and does not move it.
   */
  nextEngagementPondUser(userIds: number[]): Promise<number | null>;
  /**
   * Next user for a pond home-value alert. Separate counter from
   * nextEngagementPondUser so an alert does not skip someone on the task ring.
   * An empty list returns null and does not move it.
   */
  nextAlertPondUser(userIds: number[]): Promise<number | null>;
  /**
   * Next user for an "Update Home Details" task. Separate from both the
   * engagement-task ring and the home-value alert ring.
   */
  nextDetailsPondUser(userIds: number[]): Promise<number | null>;
  /** Remember which user received this homeowner's latest hot-engagement task. */
  recordEngagementTaskAssignee(token: string, userId: number): Promise<void>;
  /**
   * One homeowner for an intent event. Token, then Follow Up Boss id, then
   * email. Duplicate emails prefer a subscribed row, then the newest update.
   */
  matchHomeowner(keys: { token?: string; email?: string; fubPersonId?: string }): Promise<HomeownerIdentity | null>;
  /**
   * Subscribed homeowners with at least one dashboard view on or after
   * `sinceIso` (compared on the UTC date prefix). Used to find repeat viewers.
   */
  listSubscribedViewersSince(sinceIso: string): Promise<HomeownerIdentity[]>;
}

/** Calendar day in Las Vegas time (YYYY-MM-DD) — the daily send budget resets at local midnight. */
export function pacificDay(d: Date = new Date()): string {
  return d.toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" });
}

const now = () => new Date().toISOString();
const daysAgoISO = (d: number) =>
  new Date(Date.now() - d * 86_400_000).toISOString().slice(0, 10);

/**
 * Exact pipeline aggregates from light rows (email/state/zip/subscribed/
 * lastEmailedAt). Shared by both drivers so "eligible" uses the real isEligible
 * rule rather than a re-implemented SQL approximation.
 */
export function computePipelineStats(
  rows: Array<{ email?: string; state?: string; zip?: string; subscribed?: boolean; lastEmailedAt?: string | null }>,
  intervalDays: number,
): PipelineStats {
  const cutoff = Date.now() - Math.max(1, intervalDays) * 86_400_000;
  const sevenDays = Date.now() - 7 * 86_400_000;
  let total = 0;
  let eligible = 0;
  let subscribed = 0;
  let dueNow = 0;
  let emailed7d = 0;
  for (const r of rows) {
    total++;
    const elig = isEligible({ email: r.email, state: r.state, zip: r.zip });
    if (elig) eligible++;
    if (r.subscribed) subscribed++;
    const last = r.lastEmailedAt ? new Date(r.lastEmailedAt).getTime() : null;
    if (elig && r.subscribed && (last === null || last < cutoff)) dueNow++;
    if (last !== null && last >= sevenDays) emailed7d++;
  }
  return { total, eligible, subscribed, dueNow, emailed7d };
}

/* ---------------- In-memory driver (dev / build / UI verification) ---------------- */

function seed(): Map<string, Homeowner> {
  const m = new Map<string, Homeowner>();
  const demo: Homeowner = {
    id: "demo-1",
    token: "demo",
    firstName: "Jordan",
    lastName: "Avery",
    email: "jordan@example.com",
    address: "1042 Quiet Ridge Ave",
    city: "Henderson",
    state: "NV",
    zip: "89052",
    beds: 4,
    baths: 3,
    sqft: 2680,
    subscribed: true,
    source: "home-value",
    createdAt: daysAgoISO(400),
    updatedAt: now(),
    estimates: [
      { date: daysAgoISO(360), value: 612000, low: 585000, high: 639000 },
      { date: daysAgoISO(270), value: 628000, low: 601000, high: 655000 },
      { date: daysAgoISO(180), value: 641000, low: 613000, high: 669000 },
      { date: daysAgoISO(90), value: 655000, low: 626000, high: 684000 },
      { date: daysAgoISO(14), value: 672000, low: 642000, high: 702000 },
    ],
    views: [daysAgoISO(30), daysAgoISO(9), daysAgoISO(2)],
    lastEmailedAt: daysAgoISO(14),
  };
  m.set(demo.token, demo);
  return m;
}

// Persist across hot-reloads in dev via globalThis; a fresh Map per cold start.
const g = globalThis as unknown as { __homeownerStore?: Map<string, Homeowner> };
const mem: Map<string, Homeowner> = g.__homeownerStore ?? (g.__homeownerStore = seed());

const sellerSends = new Map<string, number>();
const sellerBacklogSends = new Map<string, number>();
/** key `${pacificDay}|${kind}` → count. Backlog pause window. */
const emailSignals = new Map<string, number>();
const sellerPeople = new Set<string>();
/** token → epoch ms of the last hot-engagement task claim. */
const engagementClaims = new Map<string, number>();
/** token → FUB user id that received the latest hot-engagement task. */
const engagementAssignees = new Map<string, number>();
/** Slots handed out by the in-memory pond rotation. Not durable. */
let engagementPondSeq = 0;
/** Slots handed out by home-value alert rotation. Separate from task rotation. */
let alertPondSeq = 0;
/** Slots handed out for Update Home Details tasks. Separate from the other rings. */
let detailsPondSeq = 0;
// Tokens hard-deleted by an admin: the FUB import (upsertContacts) skips these so
// a permanently-deleted contact is not re-created by the next sync.
const blockedTokens = new Set<string>();

function toIdentity(h: Homeowner): HomeownerIdentity {
  return {
    token: h.token,
    firstName: h.firstName,
    lastName: h.lastName,
    email: h.email,
    phone: h.phone,
    address: h.address,
    city: h.city,
    state: h.state,
    zip: h.zip,
    fubPersonId: h.fubPersonId,
    subscribed: h.subscribed,
    views: h.views ?? [],
  };
}

function preferIdentity(hits: Homeowner[]): Homeowner | null {
  if (!hits.length) return null;
  return [...hits].sort((a, b) => {
    if (a.subscribed !== b.subscribed) return a.subscribed ? -1 : 1;
    return a.updatedAt < b.updatedAt ? 1 : -1;
  })[0];
}

const memoryStore: HomeownerStore = {
  async getByToken(token) {
    return mem.get(token) ?? null;
  },
  async list(limit) {
    const all = [...mem.values()].sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
    return limit ? all.slice(0, limit) : all;
  },
  async listMatchRows() {
    return [...mem.values()].map((h) => ({
      token: h.token,
      firstName: h.firstName,
      lastName: h.lastName,
      email: h.email,
      phone: h.phone,
      fubPersonId: h.fubPersonId,
      address: h.address,
      city: h.city,
      state: h.state,
      zip: h.zip,
      addresses: h.addresses?.length
        ? h.addresses
        : h.address
          ? [{ street: h.address, city: h.city, state: h.state, zip: h.zip }]
          : [],
    }));
  },
  async count() {
    return mem.size;
  },
  async pipelineStats(intervalDays) {
    return computePipelineStats([...mem.values()], intervalDays);
  },
  async listDueForEmail(intervalDays, limit) {
    const cutoff = Date.now() - intervalDays * 86_400_000;
    const due = [...mem.values()].filter(
      (h) =>
        h.subscribed &&
        h.emailConsent !== false && // honor an explicit email opt-out
        (!h.lastEmailedAt || new Date(h.lastEmailedAt).getTime() < cutoff)
    );
    // Engaged contacts first (dashboard views / clicks, never opens), then
    // most-recently-updated — warm-up reputation is built by mailing the
    // engaged first.
    due.sort((a, b) => {
      const ea = hasEngaged(a) ? 1 : 0;
      const eb = hasEngaged(b) ? 1 : 0;
      if (ea !== eb) return eb - ea;
      return a.updatedAt < b.updatedAt ? 1 : -1;
    });
    return limit && limit > 0 ? due.slice(0, limit) : due;
  },
  async listNeedingValue(limit) {
    const out = [...mem.values()].filter(
      (h) => (h.estimates?.length ?? 0) === 0 && isEligible({ email: h.email, state: h.state, zip: h.zip }),
    );
    return limit && limit > 0 ? out.slice(0, limit) : out;
  },
  async countNeedingValue() {
    let n = 0;
    for (const h of mem.values()) {
      if ((h.estimates?.length ?? 0) === 0 && isEligible({ email: h.email, state: h.state, zip: h.zip })) n++;
    }
    return n;
  },
  async upsert(h) {
    const prev = mem.get(h.token);
    mem.set(h.token, {
      ...h,
      zip: storedZip(h.zip),
      addresses: h.addresses?.length ? h.addresses : prev?.addresses,
      updatedAt: now(),
    });
    return mem.get(h.token)!;
  },
  async upsertContacts(records) {
    for (const h of records) {
      if (blockedTokens.has(h.token)) continue; // permanently-deleted — never re-import
      const existing = mem.get(h.token);
      mem.set(h.token, {
        ...h,
        zip: storedZip(h.zip),
        addresses: h.addresses?.length ? h.addresses : existing?.addresses,
        // Preserve engagement + subscription history across re-imports.
        estimates: existing?.estimates ?? h.estimates,
        views: existing?.views ?? h.views,
        // One-way: Unsubscribed tag (subscribed=false) sticks; never auto-resubscribe.
        subscribed: h.subscribed === false ? false : (existing?.subscribed ?? h.subscribed),
        createdAt: existing?.createdAt ?? h.createdAt,
        lastEmailedAt: existing?.lastEmailedAt ?? h.lastEmailedAt,
        firstEmailedAt: existing?.firstEmailedAt ?? h.firstEmailedAt,
        emailCount: existing?.emailCount ?? h.emailCount,
        updatedAt: now(),
      });
    }
  },
  async recordView(token, at) {
    const h = mem.get(token);
    if (h) h.views.push(at ?? now());
  },
  async addEstimate(token, point) {
    const h = mem.get(token);
    if (h) {
      h.estimates.push(point);
      h.updatedAt = now();
    }
  },
  async updateFacts(token, facts) {
    const h = mem.get(token);
    if (h) {
      if (facts.beds != null && facts.beds > 0) h.beds = facts.beds;
      if (facts.baths != null && facts.baths > 0) h.baths = facts.baths;
      if (facts.sqft != null && facts.sqft > 0) h.sqft = facts.sqft;
      h.updatedAt = now();
    }
  },
  async markEmailed(token, at) {
    const h = mem.get(token);
    if (h) {
      const when = at ?? now();
      h.lastEmailedAt = when;
      if (!h.firstEmailedAt) h.firstEmailedAt = when;
      h.emailCount = (h.emailCount ?? 0) + 1;
    }
  },
  async unsubscribe(token) {
    const h = mem.get(token);
    if (h) h.subscribed = false;
  },
  async suppressByEmail(email) {
    const want = email.trim().toLowerCase();
    if (!want) return { matched: 0 };
    let matched = 0;
    for (const h of mem.values()) {
      if (h.subscribed && h.email.trim().toLowerCase() === want) {
        h.subscribed = false;
        h.updatedAt = now();
        matched++;
      }
    }
    return { matched };
  },
  async resubscribe(token) {
    const h = mem.get(token);
    if (h) {
      h.subscribed = true;
      h.updatedAt = now();
    }
  },
  async deleteAndBlock(token) {
    const existed = mem.delete(token);
    blockedTokens.add(token); // block even if the row was already gone
    return { deleted: existed };
  },
  async markDnc(phones, opts) {
    const set = new Set(phones.filter(Boolean));
    let matched = 0;
    let applied = 0;
    for (const h of mem.values()) {
      const p = normPhone(h.phone);
      if (p && set.has(p)) {
        matched++;
        if (opts?.apply) {
          h.dnc = true;
          h.updatedAt = now();
          applied++;
        }
      }
    }
    return { matched, applied };
  },
  async claimSellerSend(limit) {
    const day = pacificDay();
    const n = sellerSends.get(day) ?? 0;
    if (n >= limit) return false;
    sellerSends.set(day, n + 1);
    return true;
  },
  async releaseSellerSend() {
    const day = pacificDay();
    sellerSends.set(day, Math.max(0, (sellerSends.get(day) ?? 0) - 1));
  },
  async claimSellerPerson(personId) {
    if (sellerPeople.has(personId)) return false;
    sellerPeople.add(personId);
    return true;
  },
  async releaseSellerPerson(personId) {
    sellerPeople.delete(personId);
  },
  async sellerBacklogSentToday() {
    return sellerBacklogSends.get(pacificDay()) ?? 0;
  },
  async claimSellerBacklogSend(limit) {
    const day = pacificDay();
    const n = sellerBacklogSends.get(day) ?? 0;
    if (n >= limit) return false;
    sellerBacklogSends.set(day, n + 1);
    return true;
  },
  async releaseSellerBacklogSend() {
    const day = pacificDay();
    sellerBacklogSends.set(day, Math.max(0, (sellerBacklogSends.get(day) ?? 0) - 1));
  },
  async recordEmailSignal(kind) {
    const key = `${pacificDay()}|${kind}`;
    emailSignals.set(key, (emailSignals.get(key) ?? 0) + 1);
  },
  async emailSignalWindow(days) {
    const windowDays = Number.isFinite(days) && days > 0 ? Math.trunc(days) : 7;
    const cutoff = pacificDay(new Date(Date.now() - (windowDays - 1) * 86_400_000));
    const out = { sent: 0, bounces: 0, complaints: 0 };
    for (const [key, n] of emailSignals) {
      const bar = key.indexOf("|");
      const day = key.slice(0, bar);
      const kind = key.slice(bar + 1);
      if (day < cutoff) continue;
      if (kind === "sent") out.sent += n;
      else if (kind === "bounce") out.bounces += n;
      else if (kind === "complaint") out.complaints += n;
    }
    return out;
  },
  async claimEngagementTask(token, cooldownDays) {
    const last = engagementClaims.get(token) ?? null;
    const nowMs = Date.now();
    if (!engagementClaimAllowed(last, nowMs, cooldownDays)) return false;
    engagementClaims.set(token, nowMs);
    return true;
  },
  async releaseEngagementTask(token) {
    engagementClaims.delete(token);
    engagementAssignees.delete(token);
  },
  async nextEngagementPondUser(userIds) {
    if (!userIds.length) return null;
    const index = engagementPondSeq;
    engagementPondSeq += 1;
    return pondUserAt(userIds, index);
  },
  async nextAlertPondUser(userIds) {
    if (!userIds.length) return null;
    const index = alertPondSeq;
    alertPondSeq += 1;
    return pondUserAt(userIds, index);
  },
  async nextDetailsPondUser(userIds) {
    if (!userIds.length) return null;
    const index = detailsPondSeq;
    detailsPondSeq += 1;
    return pondUserAt(userIds, index);
  },
  async recordEngagementTaskAssignee(token, userId) {
    if (!token || !Number.isInteger(userId) || userId <= 0) return;
    engagementAssignees.set(token, userId);
  },
  async matchHomeowner(keys) {
    if (keys.token) {
      const byToken = mem.get(keys.token);
      if (byToken) return toIdentity(byToken);
    }
    if (keys.fubPersonId) {
      const id = keys.fubPersonId.trim();
      const byFub = preferIdentity([...mem.values()].filter((h) => h.fubPersonId === id));
      if (byFub) return toIdentity(byFub);
    }
    const email = keys.email?.trim().toLowerCase();
    if (email) {
      const byEmail = preferIdentity([...mem.values()].filter((h) => h.email.trim().toLowerCase() === email));
      if (byEmail) return toIdentity(byEmail);
    }
    return null;
  },
  async listSubscribedViewersSince(sinceIso) {
    const day = sinceIso.slice(0, 10);
    return [...mem.values()]
      .filter((h) => h.subscribed && (h.views ?? []).some((v) => v.slice(0, 10) >= day))
      .map(toIdentity);
  },
};

/** The configured connection string, under any of the names we accept:
 * DATABASE_URL (generic), POSTGRES_URL (Vercel Postgres), POSTGRES_DATABASE_URL
 * (Neon / the Vercel integration). */
function databaseUrl(): string {
  return (
    process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.POSTGRES_DATABASE_URL || ""
  );
}

export const STORE_UNCONFIGURED =
  "no database configured — set DATABASE_URL (or POSTGRES_URL / POSTGRES_DATABASE_URL) in Vercel; refusing to serve homeowner data from memory in production";

/**
 * True when a hot-engagement task may be created: never claimed, or the last
 * claim is at least `cooldownDays` old. Shared by the in-memory driver and tests
 * so the Postgres cutoff (same millisecond window) cannot drift.
 */
export function engagementClaimAllowed(
  lastClaimedAtMs: number | null,
  nowMs: number,
  cooldownDays: number,
): boolean {
  if (lastClaimedAtMs == null) return true;
  const days = Number.isFinite(cooldownDays) && cooldownDays > 0 ? cooldownDays : 14;
  return nowMs - lastClaimedAtMs >= days * 86_400_000;
}

/** User at `zeroBasedIndex` in a rotation ring. An empty ring returns null. */
export function pondUserAt(userIds: readonly number[], zeroBasedIndex: number): number | null {
  if (!userIds.length) return null;
  const n = userIds.length;
  const i = ((Math.trunc(zeroBasedIndex) % n) + n) % n;
  return userIds[i] ?? null;
}

/**
 * The in-memory driver is for dev, tests and local UI work. It is allowed in a
 * production deployment ONLY when someone asks for it by name
 * (HOMEOWNER_STORE=memory), e.g. to click through the admin UI without a
 * database. It is never selected by accident.
 */
function memoryAllowed(): boolean {
  if (process.env.HOMEOWNER_STORE === "memory") return true;
  return process.env.NODE_ENV !== "production";
}

export class StoreUnconfiguredError extends Error {
  constructor(method: string) {
    super(`homeownerStore().${method}() — ${STORE_UNCONFIGURED}`);
    this.name = "StoreUnconfiguredError";
  }
}

let loggedUnconfigured = false;

/**
 * The driver used in production when no database is configured: every method
 * throws. It throws at the call rather than when the store is selected, because
 * homeownerStore() is reached during rendering and route collection, and a
 * module-time throw would take out pages (including the admin status page whose
 * whole job is to tell you the database is missing) instead of the one operation
 * that actually needed data.
 */
function unconfiguredStore(): HomeownerStore {
  if (!loggedUnconfigured) {
    loggedUnconfigured = true;
    console.error(`[homeowners] ${STORE_UNCONFIGURED}`);
  }
  return new Proxy({} as HomeownerStore, {
    get(_target, prop) {
      // Must not look like a promise: `await homeownerStore()` would otherwise
      // call then() and swallow the failure instead of surfacing it.
      if (typeof prop !== "string" || prop === "then" || prop === "catch") return undefined;
      return async () => {
        throw new StoreUnconfiguredError(prop);
      };
    },
  });
}

/**
 * Returns the active store: Postgres when a connection string is configured,
 * the in-memory driver where that is allowed (see memoryAllowed), and otherwise
 * a driver whose every method throws StoreUnconfiguredError.
 *
 * What it deliberately no longer does is fall back to memory in production. That
 * fallback was silent, and the thing it silently lost was an unsubscribe: a
 * recipient opts out, the write lands in a per-instance Map, the instance is
 * recycled, and we mail them again. Callers still depend only on the
 * HomeownerStore interface.
 */
export function homeownerStore(): HomeownerStore {
  if (databaseUrl()) {
    // Lazy require so the pg client is never loaded in the in-memory path.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return (require("./postgres") as typeof import("./postgres")).postgresStore;
  }
  if (memoryAllowed()) return memoryStore;
  return unconfiguredStore();
}

/**
 * Which driver is active. "postgres" means homeowner data persists; "memory"
 * means the in-memory driver is in use and NOTHING persists across requests;
 * "unconfigured" means no database in production — reads and writes throw, and
 * sends are blocked. Surfaced on the admin status page so a missing database is
 * obvious at a glance. Pure: safe to call when the store itself would throw.
 */
export function storeDriver(): "postgres" | "memory" | "unconfigured" {
  if (databaseUrl()) return "postgres";
  return memoryAllowed() ? "memory" : "unconfigured";
}

/**
 * null when it is safe to send, else why it is not. In production we require
 * Postgres before mailing anyone, because every suppression signal we are
 * obliged to honour — an unsubscribe, a hard bounce, a spam complaint — is a
 * write. Without a database those writes do not outlive the instance that took
 * them, so the next run mails the person who just opted out. In dev the memory
 * driver is fine; sending is off there anyway.
 */
export function persistenceBlock(): string | null {
  if (process.env.NODE_ENV !== "production") return null;
  return storeDriver() === "postgres" ? null : STORE_UNCONFIGURED;
}

/** Digits-only last-10 of a US phone, or "" when it doesn't hold 10 digits.
 * The match key for DNC scrubs (formatting varies: "(702) 555-1234" vs "702...". */
export function normPhone(s?: string | null): string {
  const d = (s ?? "").replace(/\D/g, "");
  return d.length >= 10 ? d.slice(-10) : "";
}

/** Unguessable token for dashboard URLs. */
export function newToken(): string {
  return (
    Math.random().toString(36).slice(2) +
    Math.random().toString(36).slice(2) +
    Date.now().toString(36)
  ).slice(0, 24);
}

/* ---------------- Derived helpers (shared by dashboard + emails) ---------------- */

export function latestEstimate(h: Homeowner): EstimatePoint | null {
  return h.estimates.length ? h.estimates[h.estimates.length - 1] : null;
}

/** Total appreciation since the first tracked estimate. */
export function appreciation(h: Homeowner): { abs: number; pct: number } | null {
  if (h.estimates.length < 2) return null;
  const first = h.estimates[0].value;
  const last = h.estimates[h.estimates.length - 1].value;
  return { abs: last - first, pct: ((last - first) / first) * 100 };
}

/**
 * Lightweight behavioral engagement score (0–100) — a Fello-style "propensity"
 * proxy built from real signals we own: how often and how recently the owner
 * checks their dashboard. Not a data-vendor predictive model, but a strong,
 * honest indicator of who's paying attention to their equity.
 */
export function engagementScore(h: Homeowner): number {
  const nowMs = Date.now();
  let score = 0;
  for (const v of h.views) {
    const ageDays = (nowMs - new Date(v).getTime()) / 86_400_000;
    if (ageDays <= 7) score += 34;
    else if (ageDays <= 30) score += 20;
    else if (ageDays <= 90) score += 8;
    else score += 2;
  }
  return Math.min(100, Math.round(score));
}

/**
 * The engagement signal behind the warm-up guardrail: has this contact shown
 * real interest? True when they've opened their DASHBOARD (a recorded view),
 * which also captures the email's CTA clicks — the value email's main link lands
 * on the dashboard, so a click becomes a view. Deliberately NOT email opens:
 * opens are unreliable (Apple Mail Privacy pre-fetches them) and are never
 * recorded here. Clicks, replies-to-inbox, or dashboard views — never opens.
 */
export function hasEngaged(h: Homeowner): boolean {
  return (h.views?.length ?? 0) > 0;
}
