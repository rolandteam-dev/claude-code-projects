/**
 * Local log of high-intent asks (List With Us, cash offer, CMA, equity
 * calculator, home value request). The daily Segment Watch email reads this
 * table instead of Follow Up Boss. Repeat viewers are not written here — they
 * are derived from dashboard view timestamps.
 *
 * No database → an in-memory log, same fallback as the rest of the homeowner
 * store. A write never throws; a failed log must not fail a form.
 */
import postgres from "postgres";
import { findAlertPerson } from "@/lib/homeowners/agentAlert";
import {
  intentDedupeKey,
  intentGroupKey,
  type IntentAction,
  type IntentChannel,
} from "@/lib/homeowners/intent";
import { homeownerStore } from "@/lib/homeowners/store";

export type IntentDraft = {
  action: IntentAction;
  channel: IntentChannel;
  occurredAt?: string;
  token?: string;
  email?: string;
  phone?: string;
  fubPersonId?: string;
  firstName?: string;
  lastName?: string;
  address?: string;
  city?: string;
  state?: string;
  zip?: string;
  assignedAgent?: string;
  /**
   * Stable identity for this ask. Fello passes `fello:<Follow Up Boss event id>`
   * so the same event is never a second row. Omit it and the Pacific-day key is used.
   */
  dedupeKey?: string;
};

export type StoredIntent = {
  dedupeKey: string;
  action: IntentAction;
  channel: string;
  occurredAt: string;
  token: string;
  email: string;
  phone: string;
  fubPersonId: string;
  firstName: string;
  lastName: string;
  address: string;
  city: string;
  state: string;
  zip: string;
  assignedAgent: string;
};

type LookupAgent = (who: { email?: string; phone?: string }) => Promise<string>;

function hasDb(): boolean {
  return !!(process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.POSTGRES_DATABASE_URL);
}

let client: ReturnType<typeof postgres> | null = null;
function sql() {
  if (!client) {
    const url = (process.env.DATABASE_URL ||
      process.env.POSTGRES_URL ||
      process.env.POSTGRES_DATABASE_URL) as string;
    client = postgres(url, { max: 1, prepare: false });
  }
  return client;
}

let ready: Promise<void> | null = null;
function ensureSchema(): Promise<void> {
  if (!ready) {
    ready = sql()`
      CREATE TABLE IF NOT EXISTS homeowner_intent_events (
        dedupe_key text PRIMARY KEY,
        action text NOT NULL,
        channel text NOT NULL DEFAULT '',
        occurred_at timestamptz NOT NULL,
        token text NOT NULL DEFAULT '',
        email text NOT NULL DEFAULT '',
        phone text NOT NULL DEFAULT '',
        fub_person_id text NOT NULL DEFAULT '',
        first_name text NOT NULL DEFAULT '',
        last_name text NOT NULL DEFAULT '',
        address text NOT NULL DEFAULT '',
        city text NOT NULL DEFAULT '',
        state text NOT NULL DEFAULT '',
        zip text NOT NULL DEFAULT '',
        assigned_agent text NOT NULL DEFAULT ''
      )
    `
      .then(
        () => sql()`CREATE INDEX IF NOT EXISTS homeowner_intent_events_occurred_at ON homeowner_intent_events (occurred_at)`,
      )
      .then(() => undefined);
  }
  return ready;
}

const memoryLog: StoredIntent[] = [];
const g = globalThis as unknown as { __intentLog?: StoredIntent[] };
const mem: StoredIntent[] = g.__intentLog ?? (g.__intentLog = memoryLog);

function withTimeout(work: Promise<string>, ms: number): Promise<string> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(""), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve("");
      },
    );
  });
}

async function defaultLookup(who: { email?: string; phone?: string }): Promise<string> {
  if (!(process.env.FUB_API_KEY ?? "").trim()) return "";
  try {
    const person = await findAlertPerson(who);
    return person?.assignedName?.trim() ?? "";
  } catch {
    return "";
  }
}

function blank(value: string | undefined): string {
  return (value ?? "").trim();
}

/** Remember one ask. Same person + action + channel + Pacific day updates the time in place. Returns true when a new row was stored. */
export async function recordHomeownerIntent(
  draft: IntentDraft,
  deps?: { lookupAgent?: LookupAgent },
): Promise<boolean> {
  try {
    const occurredAt = draft.occurredAt?.trim() || new Date().toISOString();
    let matched: Awaited<ReturnType<ReturnType<typeof homeownerStore>["matchHomeowner"]>> = null;
    try {
      matched = await homeownerStore().matchHomeowner({
        token: draft.token,
        email: draft.email,
        fubPersonId: draft.fubPersonId,
      });
    } catch {
      matched = null;
    }
    const email = blank(matched?.email) || blank(draft.email);
    const token = blank(matched?.token) || blank(draft.token);
    const phone = blank(matched?.phone) || blank(draft.phone);
    const fubPersonId = blank(matched?.fubPersonId) || blank(draft.fubPersonId);
    const groupKey = intentGroupKey({ email, token, fubPersonId, phone });
    if (!groupKey) return false;
    const explicitKey = draft.dedupeKey?.trim() || "";
    const dedupeKey = explicitKey || intentDedupeKey(draft.action, groupKey, draft.channel, occurredAt);
    let assignedAgent = blank(draft.assignedAgent);
    if (!assignedAgent) {
      const lookup = deps?.lookupAgent ?? defaultLookup;
      assignedAgent = await withTimeout(lookup({ email, phone }), 2000);
    }
    const row: StoredIntent = {
      dedupeKey,
      action: draft.action,
      channel: draft.channel,
      occurredAt,
      token,
      email,
      phone,
      fubPersonId,
      firstName: blank(matched?.firstName) || blank(draft.firstName),
      lastName: blank(matched?.lastName) || blank(draft.lastName),
      address: blank(matched?.address) || blank(draft.address),
      city: blank(matched?.city) || blank(draft.city),
      state: blank(matched?.state) || blank(draft.state),
      zip: blank(matched?.zip) || blank(draft.zip),
      assignedAgent,
    };
    if (!hasDb()) {
      const existing = mem.find((item) => item.dedupeKey === row.dedupeKey);
      if (!existing) {
        mem.push(row);
        return true;
      }
      if (explicitKey) return false;
      if (Date.parse(row.occurredAt) >= Date.parse(existing.occurredAt)) {
        if (!row.assignedAgent) row.assignedAgent = existing.assignedAgent;
        Object.assign(existing, row);
      }
      return false;
    }
    await ensureSchema();
    if (explicitKey) {
      const inserted = await sql()`
        INSERT INTO homeowner_intent_events (
          dedupe_key, action, channel, occurred_at, token, email, phone, fub_person_id,
          first_name, last_name, address, city, state, zip, assigned_agent
        ) VALUES (
          ${row.dedupeKey}, ${row.action}, ${row.channel}, ${row.occurredAt}, ${row.token},
          ${row.email}, ${row.phone}, ${row.fubPersonId}, ${row.firstName}, ${row.lastName},
          ${row.address}, ${row.city}, ${row.state}, ${row.zip}, ${row.assignedAgent}
        )
        ON CONFLICT (dedupe_key) DO NOTHING
        RETURNING dedupe_key
      `;
      return inserted.length > 0;
    }
    await sql()`
      INSERT INTO homeowner_intent_events (
        dedupe_key, action, channel, occurred_at, token, email, phone, fub_person_id,
        first_name, last_name, address, city, state, zip, assigned_agent
      ) VALUES (
        ${row.dedupeKey}, ${row.action}, ${row.channel}, ${row.occurredAt}, ${row.token},
        ${row.email}, ${row.phone}, ${row.fubPersonId}, ${row.firstName}, ${row.lastName},
        ${row.address}, ${row.city}, ${row.state}, ${row.zip}, ${row.assignedAgent}
      )
      ON CONFLICT (dedupe_key) DO UPDATE SET
        occurred_at = GREATEST(homeowner_intent_events.occurred_at, EXCLUDED.occurred_at),
        assigned_agent = COALESCE(NULLIF(EXCLUDED.assigned_agent, ''), homeowner_intent_events.assigned_agent),
        fub_person_id = COALESCE(NULLIF(EXCLUDED.fub_person_id, ''), homeowner_intent_events.fub_person_id),
        token = COALESCE(NULLIF(EXCLUDED.token, ''), homeowner_intent_events.token),
        first_name = COALESCE(NULLIF(EXCLUDED.first_name, ''), homeowner_intent_events.first_name),
        last_name = COALESCE(NULLIF(EXCLUDED.last_name, ''), homeowner_intent_events.last_name),
        address = COALESCE(NULLIF(EXCLUDED.address, ''), homeowner_intent_events.address),
        city = COALESCE(NULLIF(EXCLUDED.city, ''), homeowner_intent_events.city),
        state = COALESCE(NULLIF(EXCLUDED.state, ''), homeowner_intent_events.state),
        zip = COALESCE(NULLIF(EXCLUDED.zip, ''), homeowner_intent_events.zip)
    `;
    return true;
  } catch {
    // The form already succeeded. Losing the log line is better than a 500.
    return false;
  }
}

/* eslint-disable @typescript-eslint/no-explicit-any */
function rowToStored(r: any): StoredIntent {
  return {
    dedupeKey: String(r.dedupe_key ?? ""),
    action: r.action,
    channel: String(r.channel ?? ""),
    occurredAt: new Date(r.occurred_at).toISOString(),
    token: String(r.token ?? ""),
    email: String(r.email ?? ""),
    phone: String(r.phone ?? ""),
    fubPersonId: String(r.fub_person_id ?? ""),
    firstName: String(r.first_name ?? ""),
    lastName: String(r.last_name ?? ""),
    address: String(r.address ?? ""),
    city: String(r.city ?? ""),
    state: String(r.state ?? ""),
    zip: String(r.zip ?? ""),
    assignedAgent: String(r.assigned_agent ?? ""),
  };
}
/* eslint-enable @typescript-eslint/no-explicit-any */

export async function listIntentEventsSince(since: Date): Promise<StoredIntent[]> {
  try {
    if (!hasDb()) {
      const cutoff = since.getTime();
      return mem.filter((item) => Date.parse(item.occurredAt) >= cutoff);
    }
    await ensureSchema();
    const rows = await sql()`
      SELECT * FROM homeowner_intent_events
      WHERE occurred_at >= ${since.toISOString()}
      ORDER BY occurred_at DESC
    `;
    return rows.map(rowToStored);
  } catch {
    return [];
  }
}
