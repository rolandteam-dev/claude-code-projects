/**
 * Ruuster contact state: cadence, clicks, suppression, and send stats.
 *
 * Production sends require Postgres so an unsubscribe outlives the instance
 * that took it. Tests and local preview use the memory driver.
 */
import { normalizeEmail, type SuppressReason } from "@/lib/engine/suppression";

export type RuusterClick = {
  at: string;
  action: string;
  listingId?: string;
  city?: string;
  price?: number;
};

export type RuusterContact = {
  email: string;
  firstName: string;
  fubPersonId?: string;
  lastSentAt?: string;
  clickedListing: boolean;
  paused: boolean;
  clicks: RuusterClick[];
};

export type DailyStats = {
  day: string;
  sent: number;
  bounces: number;
  complaints: number;
};

export type RuusterStore = {
  get(email: string): Promise<RuusterContact | null>;
  upsert(contact: Partial<RuusterContact> & { email: string }): Promise<RuusterContact>;
  recordSend(email: string, at: Date): Promise<void>;
  recordClick(email: string, click: RuusterClick): Promise<RuusterContact>;
  suppress(email: string, reason: SuppressReason | "pause"): Promise<void>;
  suppressionReason(email: string): Promise<SuppressReason | "pause" | null>;
  listSuppressed(): Promise<Array<{ email: string; reason: SuppressReason | "pause" }>>;
  listExclusionEmails(): Promise<string[]>;
  upsertExclusions(
    emails: readonly string[],
    source: string,
  ): Promise<{ inserted: number; alreadyPresent: number; total: number }>;
  recordSignal(kind: "bounce" | "complaint", at?: Date): Promise<void>;
  stats(now?: Date): Promise<{
    sent: number;
    bounces: number;
    complaints: number;
    complaintsToday: number;
    trailingSends: number;
    trailingComplaints: number;
    sentToday: number;
  }>;
};

const memoryContacts = new Map<string, RuusterContact>();
const memorySuppress = new Map<string, SuppressReason | "pause">();
const memoryDays = new Map<string, DailyStats>();
const memoryExclusions = new Map<string, { source: string; importedAt: string }>();

function emptyContact(email: string): RuusterContact {
  return { email, firstName: "", clickedListing: false, paused: false, clicks: [] };
}

function dayKey(at: Date): string {
  return at.toISOString().slice(0, 10);
}

function bumpDay(day: string, field: keyof Omit<DailyStats, "day">, n = 1): void {
  const row = memoryDays.get(day) ?? { day, sent: 0, bounces: 0, complaints: 0 };
  row[field] += n;
  memoryDays.set(day, row);
}

export const memoryRuusterStore: RuusterStore = {
  async get(email) {
    return memoryContacts.get(normalizeEmail(email)) ?? null;
  },
  async upsert(input) {
    const email = normalizeEmail(input.email);
    const prev = memoryContacts.get(email) ?? emptyContact(email);
    const next: RuusterContact = {
      ...prev,
      ...input,
      email,
      clicks: input.clicks ?? prev.clicks,
    };
    memoryContacts.set(email, next);
    return next;
  },
  async recordSend(email, at) {
    const contact = (await this.get(email)) ?? emptyContact(normalizeEmail(email));
    contact.lastSentAt = at.toISOString();
    memoryContacts.set(contact.email, contact);
    bumpDay(dayKey(at), "sent");
  },
  async recordClick(email, click) {
    const contact = (await this.get(email)) ?? emptyContact(normalizeEmail(email));
    contact.clicks = [...contact.clicks, click].slice(-40);
    if (click.action === "listing" || click.action === "search") contact.clickedListing = true;
    if (click.action === "pause" || click.action === "unsubscribe") contact.paused = true;
    memoryContacts.set(contact.email, contact);
    return contact;
  },
  async suppress(email, reason) {
    const key = normalizeEmail(email);
    memorySuppress.set(key, reason);
    const contact = (await this.get(key)) ?? emptyContact(key);
    contact.paused = true;
    memoryContacts.set(key, contact);
  },
  async suppressionReason(email) {
    return memorySuppress.get(normalizeEmail(email)) ?? null;
  },
  async listSuppressed() {
    return [...memorySuppress.entries()].map(([email, reason]) => ({ email, reason }));
  },
  async listExclusionEmails() {
    return [...memoryExclusions.keys()];
  },
  async upsertExclusions(emails, source) {
    let inserted = 0;
    let alreadyPresent = 0;
    const importedAt = new Date().toISOString();
    const label = source.trim() || "import";
    for (const raw of emails) {
      const email = normalizeEmail(raw);
      if (!email.includes("@")) continue;
      if (memoryExclusions.has(email)) alreadyPresent += 1;
      else inserted += 1;
      memoryExclusions.set(email, { source: label, importedAt });
    }
    return { inserted, alreadyPresent, total: memoryExclusions.size };
  },
  async recordSignal(kind, at = new Date()) {
    bumpDay(dayKey(at), kind === "bounce" ? "bounces" : "complaints");
  },
  async stats(now = new Date()) {
    const today = dayKey(now);
    let sent = 0;
    let bounces = 0;
    let complaints = 0;
    let trailingSends = 0;
    let trailingComplaints = 0;
    const cutoff = new Date(now.getTime() - 7 * 86_400_000).toISOString().slice(0, 10);
    for (const row of memoryDays.values()) {
      sent += row.sent;
      bounces += row.bounces;
      complaints += row.complaints;
      if (row.day >= cutoff) {
        trailingSends += row.sent;
        trailingComplaints += row.complaints;
      }
    }
    const todayRow = memoryDays.get(today);
    return {
      sent,
      bounces,
      complaints,
      complaintsToday: todayRow?.complaints ?? 0,
      trailingSends,
      trailingComplaints,
      sentToday: todayRow?.sent ?? 0,
    };
  },
};

export function resetMemoryRuusterStore(): void {
  memoryContacts.clear();
  memorySuppress.clear();
  memoryDays.clear();
  memoryExclusions.clear();
}

function databaseUrl(): string {
  return process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.POSTGRES_DATABASE_URL || "";
}

function memoryAllowed(): boolean {
  if (process.env.RUUSTER_STORE === "memory") return true;
  return process.env.NODE_ENV !== "production";
}

export function ruusterStoreDriver(): "postgres" | "memory" | "unconfigured" {
  if (databaseUrl() && process.env.RUUSTER_STORE !== "memory") return "postgres";
  return memoryAllowed() ? "memory" : "unconfigured";
}

export function ruusterPersistenceBlock(): string | null {
  if (process.env.NODE_ENV !== "production") return null;
  return ruusterStoreDriver() === "postgres"
    ? null
    : "no database configured — HomeAlerts will not send until DATABASE_URL is set";
}

export function ruusterStore(): RuusterStore {
  if (ruusterStoreDriver() === "postgres") {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return (require("./postgres") as typeof import("./postgres")).postgresRuusterStore;
  }
  if (ruusterStoreDriver() === "memory") return memoryRuusterStore;
  return new Proxy({} as RuusterStore, {
    get(_target, prop) {
      if (typeof prop !== "string" || prop === "then" || prop === "catch") return undefined;
      return async () => {
        throw new Error("ruuster store is unconfigured");
      };
    },
  });
}
