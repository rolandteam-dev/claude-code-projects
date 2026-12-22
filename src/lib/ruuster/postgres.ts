/**
 * Postgres driver for Ruuster cadence, clicks, suppression, and daily stats.
 * Schema is created lazily, the same way the homeowner store does it.
 */
import postgres from "postgres";
import { normalizeEmail, type SuppressReason } from "@/lib/engine/suppression";
import type { RuusterClick, RuusterContact, RuusterStore } from "./store";

let sqlClient: ReturnType<typeof postgres> | null = null;
function sql() {
  if (!sqlClient) {
    const url = (process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.POSTGRES_DATABASE_URL) as string;
    sqlClient = postgres(url, { max: 1, prepare: false });
  }
  return sqlClient;
}

let ready: Promise<void> | null = null;
function ensureSchema(): Promise<void> {
  if (!ready) {
    const s = sql();
    ready = s`
      CREATE TABLE IF NOT EXISTS ruuster_contacts (
        email text PRIMARY KEY,
        first_name text NOT NULL DEFAULT '',
        fub_person_id text,
        last_sent_at timestamptz,
        clicked_listing boolean NOT NULL DEFAULT false,
        paused boolean NOT NULL DEFAULT false,
        clicks jsonb NOT NULL DEFAULT '[]'::jsonb
      )
    `
      .then(
        () => s`CREATE TABLE IF NOT EXISTS ruuster_suppression (
          email text PRIMARY KEY,
          reason text NOT NULL,
          created_at timestamptz NOT NULL DEFAULT now()
        )`,
      )
      .then(
        () => s`CREATE TABLE IF NOT EXISTS ruuster_daily_stats (
          day text PRIMARY KEY,
          sent int NOT NULL DEFAULT 0,
          bounces int NOT NULL DEFAULT 0,
          complaints int NOT NULL DEFAULT 0
        )`,
      )
      .then(
        () => s`CREATE TABLE IF NOT EXISTS ruuster_exclusions (
          email text PRIMARY KEY,
          source text NOT NULL DEFAULT 'import',
          imported_at timestamptz NOT NULL DEFAULT now()
        )`,
      )
      .then(() => undefined);
  }
  return ready;
}

function asContact(row: {
  email: string;
  first_name: string;
  fub_person_id: string | null;
  last_sent_at: Date | string | null;
  clicked_listing: boolean;
  paused: boolean;
  clicks: RuusterClick[] | string;
}): RuusterContact {
  const clicks = Array.isArray(row.clicks) ? row.clicks : [];
  return {
    email: row.email,
    firstName: row.first_name,
    fubPersonId: row.fub_person_id ?? undefined,
    lastSentAt: row.last_sent_at ? new Date(row.last_sent_at).toISOString() : undefined,
    clickedListing: row.clicked_listing,
    paused: row.paused,
    clicks,
  };
}

async function bump(day: string, field: "sent" | "bounces" | "complaints"): Promise<void> {
  await ensureSchema();
  const s = sql();
  if (field === "sent") {
    await s`INSERT INTO ruuster_daily_stats (day, sent) VALUES (${day}, 1)
      ON CONFLICT (day) DO UPDATE SET sent = ruuster_daily_stats.sent + 1`;
  } else if (field === "bounces") {
    await s`INSERT INTO ruuster_daily_stats (day, bounces) VALUES (${day}, 1)
      ON CONFLICT (day) DO UPDATE SET bounces = ruuster_daily_stats.bounces + 1`;
  } else {
    await s`INSERT INTO ruuster_daily_stats (day, complaints) VALUES (${day}, 1)
      ON CONFLICT (day) DO UPDATE SET complaints = ruuster_daily_stats.complaints + 1`;
  }
}

export const postgresRuusterStore: RuusterStore = {
  async get(email) {
    await ensureSchema();
    const rows = await sql()`SELECT * FROM ruuster_contacts WHERE email = ${normalizeEmail(email)}`;
    return rows[0] ? asContact(rows[0] as Parameters<typeof asContact>[0]) : null;
  },
  async upsert(input) {
    await ensureSchema();
    const email = normalizeEmail(input.email);
    const prev = (await this.get(email)) ?? {
      email,
      firstName: "",
      clickedListing: false,
      paused: false,
      clicks: [],
    };
    const next: RuusterContact = { ...prev, ...input, email, clicks: input.clicks ?? prev.clicks };
    await sql()`
      INSERT INTO ruuster_contacts (email, first_name, fub_person_id, last_sent_at, clicked_listing, paused, clicks)
      VALUES (${next.email}, ${next.firstName}, ${next.fubPersonId ?? null}, ${next.lastSentAt ?? null}, ${next.clickedListing}, ${next.paused}, ${sql().json(next.clicks)})
      ON CONFLICT (email) DO UPDATE SET
        first_name = EXCLUDED.first_name,
        fub_person_id = EXCLUDED.fub_person_id,
        last_sent_at = EXCLUDED.last_sent_at,
        clicked_listing = EXCLUDED.clicked_listing,
        paused = EXCLUDED.paused,
        clicks = EXCLUDED.clicks
    `;
    return next;
  },
  async recordSend(email, at) {
    const contact = (await this.get(email)) ?? {
      email: normalizeEmail(email),
      firstName: "",
      clickedListing: false,
      paused: false,
      clicks: [],
    };
    contact.lastSentAt = at.toISOString();
    await this.upsert(contact);
    await bump(at.toISOString().slice(0, 10), "sent");
  },
  async recordClick(email, click) {
    const contact = (await this.get(email)) ?? {
      email: normalizeEmail(email),
      firstName: "",
      clickedListing: false,
      paused: false,
      clicks: [],
    };
    contact.clicks = [...contact.clicks, click].slice(-40);
    if (click.action === "listing" || click.action === "search") contact.clickedListing = true;
    if (click.action === "pause" || click.action === "unsubscribe") contact.paused = true;
    return this.upsert(contact);
  },
  async suppress(email, reason) {
    await ensureSchema();
    const key = normalizeEmail(email);
    await sql()`
      INSERT INTO ruuster_suppression (email, reason) VALUES (${key}, ${reason})
      ON CONFLICT (email) DO UPDATE SET reason = EXCLUDED.reason
    `;
    const contact = (await this.get(key)) ?? {
      email: key,
      firstName: "",
      clickedListing: false,
      paused: true,
      clicks: [],
    };
    contact.paused = true;
    await this.upsert(contact);
  },
  async suppressionReason(email) {
    await ensureSchema();
    const rows = await sql()`SELECT reason FROM ruuster_suppression WHERE email = ${normalizeEmail(email)}`;
    const reason = rows[0]?.reason;
    return typeof reason === "string" ? (reason as SuppressReason | "pause") : null;
  },
  async listSuppressed() {
    await ensureSchema();
    const rows = await sql()`SELECT email, reason FROM ruuster_suppression`;
    return rows.map((row) => ({ email: String(row.email), reason: row.reason as SuppressReason | "pause" }));
  },
  async listExclusionEmails() {
    await ensureSchema();
    const rows = await sql()`SELECT email FROM ruuster_exclusions`;
    return rows.map((row) => normalizeEmail(String(row.email))).filter((email) => email.includes("@"));
  },
  async upsertExclusions(emails, source) {
    await ensureSchema();
    const unique = [...new Set(emails.map((email) => normalizeEmail(email)).filter((email) => email.includes("@")))];
    const label = source.trim() || "import";
    let alreadyPresent = 0;
    if (unique.length) {
      const existing = await sql()`SELECT email FROM ruuster_exclusions WHERE email = ANY(${unique})`;
      alreadyPresent = existing.length;
    }
    const chunkSize = 500;
    for (let i = 0; i < unique.length; i += chunkSize) {
      const chunk = unique.slice(i, i + chunkSize).map((email) => ({ email, source: label }));
      await sql()`
        INSERT INTO ruuster_exclusions ${sql()(chunk, "email", "source")}
        ON CONFLICT (email) DO UPDATE SET
          source = EXCLUDED.source,
          imported_at = now()
      `;
    }
    const totalRows = await sql()`SELECT count(*)::int AS n FROM ruuster_exclusions`;
    const total = Number(totalRows[0]?.n) || 0;
    return { inserted: unique.length - alreadyPresent, alreadyPresent, total };
  },
  async recordSignal(kind, at = new Date()) {
    await bump(at.toISOString().slice(0, 10), kind === "bounce" ? "bounces" : "complaints");
  },
  async stats(now = new Date()) {
    await ensureSchema();
    const rows = await sql()`SELECT day, sent, bounces, complaints FROM ruuster_daily_stats`;
    const today = now.toISOString().slice(0, 10);
    const cutoff = new Date(now.getTime() - 7 * 86_400_000).toISOString().slice(0, 10);
    let sent = 0;
    let bounces = 0;
    let complaints = 0;
    let trailingSends = 0;
    let trailingComplaints = 0;
    let sentToday = 0;
    let complaintsToday = 0;
    for (const row of rows) {
      sent += Number(row.sent) || 0;
      bounces += Number(row.bounces) || 0;
      complaints += Number(row.complaints) || 0;
      if (String(row.day) >= cutoff) {
        trailingSends += Number(row.sent) || 0;
        trailingComplaints += Number(row.complaints) || 0;
      }
      if (String(row.day) === today) {
        sentToday = Number(row.sent) || 0;
        complaintsToday = Number(row.complaints) || 0;
      }
    }
    return { sent, bounces, complaints, complaintsToday, trailingSends, trailingComplaints, sentToday };
  },
};

export async function closePostgresRuusterStore(): Promise<void> {
  if (!sqlClient) return;
  const client = sqlClient;
  sqlClient = null;
  ready = null;
  await client.end({ timeout: 5 });
}
