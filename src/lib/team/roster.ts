/**
 * Team roster — a Postgres mirror of the Slack workspace members, synced monthly
 * (src/app/api/cron/slack-roster-sync). Deactivated Slack accounts are the
 * "former teammates" the Referral Watch flags; active accounts are current team
 * (excluded so they never trigger). Keeps the list current as people join/leave
 * without a manual CSV re-upload.
 *
 * Falls back to the static src/content/formerAgents.ts list when no database is
 * configured or the roster hasn't been synced yet, so the Referral Watch always
 * has a list to work from.
 */
import postgres from "postgres";
import { formerAgents } from "@/content/formerAgents";
import { formerDepartures } from "@/content/formerDepartures";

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
      CREATE TABLE IF NOT EXISTS team_members (
        slack_id text PRIMARY KEY,
        name text NOT NULL DEFAULT '',
        status text NOT NULL DEFAULT '',
        is_bot boolean NOT NULL DEFAULT false,
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `
      .then(() => s`ALTER TABLE team_members ADD COLUMN IF NOT EXISTS departed_at date`)
      .then(() => s`ALTER TABLE team_members ADD COLUMN IF NOT EXISTS excluded boolean NOT NULL DEFAULT false`)
      .then(() => undefined);
    ready.catch(() => {
      ready = null;
    });
  }
  return ready;
}

export type SlackMember = {
  id: string;
  name: string;
  status: "Active" | "Deactivated";
  isBot: boolean;
  /** Set when this sync observed the account as deactivated. Null keeps any earlier date. */
  departedAt?: string | null;
};

function dateOnly(value: unknown): string | null {
  if (!value) return null;
  if (value instanceof Date) {
    const y = value.getUTCFullYear();
    const m = String(value.getUTCMonth() + 1).padStart(2, "0");
    const d = String(value.getUTCDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }
  const match = String(value).match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : null;
}

/** Today's date in Pacific, YYYY-MM-DD. Slack's users.list has no deactivation timestamp. */
export function pacificToday(now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Los_Angeles",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

/** Deactivated (former) teammate names with a first + last. Falls back to the
 * static list when no DB / not yet synced. */
export async function formerAgentNames(): Promise<string[]> {
  if (!hasDb()) return formerAgents;
  try {
    await ensureSchema();
    const rows = await sql()`
      SELECT name FROM team_members
      WHERE status = 'Deactivated' AND is_bot = false AND excluded = false
    `;
    const names = rows
      .map((r) => String(r.name ?? "").trim())
      .filter((n) => n.split(/\s+/).filter(Boolean).length >= 2);
    return names.length ? names : formerAgents; // not synced yet → static seed
  } catch {
    return formerAgents;
  }
}

export type RosterPerson = { name: string; departedAt: string | null };

/**
 * Deactivated, non-excluded teammates with a departure date when we have one.
 * Empty when there is no database. Does not fall back to the undated static
 * list — the date-gated MLS match needs a real date or it stays quiet.
 */
export async function formerRoster(): Promise<RosterPerson[]> {
  if (!hasDb()) return [];
  try {
    await ensureSchema();
    const rows = await sql()`
      SELECT name, departed_at FROM team_members
      WHERE status = 'Deactivated' AND is_bot = false AND excluded = false
    `;
    return rows
      .map((row) => ({
        name: String(row.name ?? "").trim(),
        departedAt: dateOnly(row.departed_at),
      }))
      .filter((row) => row.name.split(/\s+/).filter(Boolean).length >= 2);
  } catch {
    return [];
  }
}

/**
 * Idempotent seed of the Slack deactivation export. Inserts missing members
 * as Deactivated and never moves a departure date later. An excluded row
 * (Molly Roland) stays excluded. Does not flip a rejoined Active member
 * back to Deactivated.
 */
export async function ensureDepartureSeed(): Promise<{ upserted: number } | { skipped: "no_db" }> {
  if (!hasDb()) return { skipped: "no_db" };
  await ensureSchema();
  for (const person of formerDepartures) {
    await sql()`
      INSERT INTO team_members (slack_id, name, status, is_bot, departed_at, excluded, updated_at)
      VALUES (${person.slackId}, ${person.name}, 'Deactivated', false, ${person.departedAt}, ${person.excluded}, now())
      ON CONFLICT (slack_id) DO UPDATE SET
        departed_at = CASE
          WHEN team_members.departed_at IS NULL THEN EXCLUDED.departed_at
          WHEN EXCLUDED.departed_at IS NULL THEN team_members.departed_at
          ELSE LEAST(team_members.departed_at, EXCLUDED.departed_at)
        END,
        excluded = team_members.excluded OR EXCLUDED.excluded,
        updated_at = now()
    `;
  }
  return { upserted: formerDepartures.length };
}

/** Upsert the Slack members into the roster. Returns counts. */
export async function syncRoster(members: SlackMember[]): Promise<{ total: number; deactivated: number; active: number; bots: number }> {
  const counts = {
    total: members.length,
    deactivated: members.filter((m) => m.status === "Deactivated" && !m.isBot).length,
    active: members.filter((m) => m.status === "Active" && !m.isBot).length,
    bots: members.filter((m) => m.isBot).length,
  };
  if (!hasDb() || members.length === 0) return counts;
  await ensureSchema();
  for (const m of members) {
    const departedAt = m.departedAt || null;
    await sql()`
      INSERT INTO team_members (slack_id, name, status, is_bot, departed_at, updated_at)
      VALUES (${m.id}, ${m.name}, ${m.status}, ${m.isBot}, ${departedAt}, now())
      ON CONFLICT (slack_id) DO UPDATE SET
        name = EXCLUDED.name,
        status = EXCLUDED.status,
        is_bot = EXCLUDED.is_bot,
        departed_at = CASE
          WHEN team_members.departed_at IS NULL THEN EXCLUDED.departed_at
          WHEN EXCLUDED.departed_at IS NULL THEN team_members.departed_at
          ELSE LEAST(team_members.departed_at, EXCLUDED.departed_at)
        END,
        updated_at = now()
    `;
  }
  return counts;
}
