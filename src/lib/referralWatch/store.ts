/**
 * Postgres store for Referral Watch findings. Same lazy schema as the rest
 * of the homeowner engine: the table is created on first use.
 */
import postgres from "postgres";
import type { StoredAlert } from "./model";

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
    const s = sql();
    ready = s`
      CREATE TABLE IF NOT EXISTS referral_watch_alerts (
        dedupe_key text PRIMARY KEY,
        agent_name text NOT NULL DEFAULT '',
        address text NOT NULL DEFAULT '',
        city text NOT NULL DEFAULT '',
        zip text NOT NULL DEFAULT '',
        mls_id text NOT NULL DEFAULT '',
        side text NOT NULL DEFAULT '',
        close_date date,
        client_name text NOT NULL DEFAULT '',
        fub_person_id text NOT NULL DEFAULT '',
        fub_name text NOT NULL DEFAULT '',
        fub_source text NOT NULL DEFAULT '',
        confidence text NOT NULL DEFAULT '',
        evidence text NOT NULL DEFAULT '',
        notes text NOT NULL DEFAULT '',
        status text NOT NULL DEFAULT 'open',
        emailed_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `
      .then(() => s`CREATE INDEX IF NOT EXISTS referral_watch_alerts_status ON referral_watch_alerts (status)`)
      .then(() => undefined);
    ready.catch(() => {
      ready = null;
    });
  }
  return ready;
}

type Row = {
  dedupe_key: string;
  agent_name: string;
  address: string;
  city: string;
  zip: string;
  mls_id: string;
  side: string;
  close_date: Date | string | null;
  client_name: string;
  fub_person_id: string;
  fub_name: string;
  fub_source: string;
  confidence: string;
  evidence: string;
  notes: string;
  status: string;
  emailed_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
};

function iso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toISOString();
}

function closeDateOf(value: Date | string | null): string {
  if (!value) return "";
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

function toAlert(row: Row): StoredAlert {
  const status = row.status === "paid" || row.status === "dismissed" ? row.status : "open";
  return {
    dedupeKey: row.dedupe_key,
    agentName: row.agent_name || "",
    address: row.address || "",
    city: row.city || "",
    zip: row.zip || "",
    mlsId: row.mls_id || "",
    side: row.side || "",
    closeDate: closeDateOf(row.close_date),
    clientName: row.client_name || "",
    fubPersonId: row.fub_person_id || "",
    fubName: row.fub_name || "",
    fubSource: row.fub_source || "",
    confidence: row.confidence || "",
    evidence: row.evidence || "",
    notes: row.notes || "",
    status,
    emailedAt: iso(row.emailed_at),
    createdAt: iso(row.created_at) || new Date().toISOString(),
    updatedAt: iso(row.updated_at) || new Date().toISOString(),
  };
}

export function referralStoreConfigured(): boolean {
  return hasDb();
}

export async function getAlertByKey(dedupeKey: string): Promise<StoredAlert | null> {
  if (!hasDb()) return null;
  await ensureSchema();
  const rows = await sql()<Row[]>`SELECT * FROM referral_watch_alerts WHERE dedupe_key = ${dedupeKey} LIMIT 1`;
  return rows[0] ? toAlert(rows[0]) : null;
}

export async function saveAlert(row: StoredAlert): Promise<void> {
  if (!hasDb()) throw new Error("no database configured");
  await ensureSchema();
  const closeDate = row.closeDate || null;
  const emailedAt = row.emailedAt;
  const createdAt = row.createdAt;
  await sql()`
    INSERT INTO referral_watch_alerts (
      dedupe_key, agent_name, address, city, zip, mls_id, side, close_date,
      client_name, fub_person_id, fub_name, fub_source, confidence, evidence, notes,
      status, emailed_at, created_at, updated_at
    ) VALUES (
      ${row.dedupeKey}, ${row.agentName}, ${row.address}, ${row.city}, ${row.zip}, ${row.mlsId},
      ${row.side}, ${closeDate}, ${row.clientName}, ${row.fubPersonId}, ${row.fubName},
      ${row.fubSource}, ${row.confidence}, ${row.evidence}, ${row.notes}, ${row.status},
      ${emailedAt}, ${createdAt}, ${row.updatedAt}
    )
    ON CONFLICT (dedupe_key) DO UPDATE SET
      agent_name = EXCLUDED.agent_name,
      address = EXCLUDED.address,
      city = EXCLUDED.city,
      zip = EXCLUDED.zip,
      mls_id = EXCLUDED.mls_id,
      side = EXCLUDED.side,
      close_date = EXCLUDED.close_date,
      client_name = EXCLUDED.client_name,
      fub_person_id = EXCLUDED.fub_person_id,
      fub_name = EXCLUDED.fub_name,
      fub_source = EXCLUDED.fub_source,
      confidence = EXCLUDED.confidence,
      evidence = EXCLUDED.evidence,
      notes = EXCLUDED.notes,
      status = EXCLUDED.status,
      emailed_at = referral_watch_alerts.emailed_at,
      created_at = referral_watch_alerts.created_at,
      updated_at = EXCLUDED.updated_at
  `;
}

export async function listOpenAlerts(): Promise<StoredAlert[]> {
  if (!hasDb()) return [];
  await ensureSchema();
  const rows = await sql()<Row[]>`
    SELECT * FROM referral_watch_alerts
    WHERE status = 'open'
    ORDER BY created_at DESC
    LIMIT 500
  `;
  return rows.map(toAlert);
}

export async function listRecentAlerts(limit = 300): Promise<StoredAlert[]> {
  if (!hasDb()) return [];
  await ensureSchema();
  const n = Math.min(Math.max(limit, 1), 500);
  const rows = await sql()<Row[]>`
    SELECT * FROM referral_watch_alerts
    ORDER BY updated_at DESC
    LIMIT ${n}
  `;
  return rows.map(toAlert);
}

/** Every stored finding, so an MLS name match can be dropped for the same property. */
export async function listAlertPropertyRefs(): Promise<Array<{ mlsId: string; address: string }>> {
  if (!hasDb()) return [];
  await ensureSchema();
  const rows = await sql()`SELECT mls_id, address FROM referral_watch_alerts`;
  return rows.map((row) => ({ mlsId: String(row.mls_id ?? ""), address: String(row.address ?? "") }));
}

export async function markAlertsEmailed(dedupeKeys: string[]): Promise<number> {
  const keys = dedupeKeys.filter(Boolean);
  if (!hasDb() || keys.length === 0) return 0;
  await ensureSchema();
  const rows = await sql()`
    UPDATE referral_watch_alerts
    SET emailed_at = now(), updated_at = now()
    WHERE dedupe_key = ANY(${keys}) AND status = 'open' AND emailed_at IS NULL
    RETURNING dedupe_key
  `;
  return rows.length;
}

export const referralAlertStore = {
  getByKey: getAlertByKey,
  save: saveAlert,
  listOpen: listOpenAlerts,
};
