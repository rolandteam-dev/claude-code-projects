/**
 * Postgres-backed HomeownerStore driver. Activated by store.ts when
 * DATABASE_URL is present (Vercel Postgres / Neon / Supabase — any Postgres
 * connection string). Schema is created lazily and idempotently on first use,
 * so there's no separate migration step for this single-table MVP. Estimates
 * and views are stored as JSONB arrays to mirror the record shape exactly.
 */
import postgres from "postgres";
import { computePipelineStats, pacificDay, pondUserAt, type EstimatePoint, type Homeowner, type HomeownerAddress, type HomeownerIdentity, type HomeownerMatchRow, type HomeownerStore } from "./store";
import { storedZip } from "./zip";

let sqlClient: ReturnType<typeof postgres> | null = null;
function sql() {
  if (!sqlClient) {
    // max:1 keeps connection use serverless-friendly; use a pooled connection
    // string (e.g. Neon's -pooler host) in production.
    const url = (process.env.DATABASE_URL ||
      process.env.POSTGRES_URL ||
      process.env.POSTGRES_DATABASE_URL) as string;
    sqlClient = postgres(url, { max: 1, prepare: false });
  }
  return sqlClient;
}

let ready: Promise<void> | null = null;
function ensureSchema(): Promise<void> {
  if (!ready) {
    const s = sql();
    ready = s`
      CREATE TABLE IF NOT EXISTS homeowners (
        id text PRIMARY KEY,
        token text UNIQUE NOT NULL,
        first_name text NOT NULL DEFAULT '',
        last_name text NOT NULL DEFAULT '',
        email text NOT NULL DEFAULT '',
        phone text,
        address text NOT NULL DEFAULT '',
        city text NOT NULL DEFAULT '',
        state text NOT NULL DEFAULT 'NV',
        zip text NOT NULL DEFAULT '',
        beds int,
        baths numeric,
        sqft int,
        subscribed boolean NOT NULL DEFAULT true,
        source text NOT NULL DEFAULT 'manual',
        fub_person_id text,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        last_emailed_at timestamptz,
        first_emailed_at timestamptz,
        email_count int NOT NULL DEFAULT 0,
        email_consent boolean,
        call_text_consent boolean,
        dnc boolean,
        estimates jsonb NOT NULL DEFAULT '[]'::jsonb,
        views jsonb NOT NULL DEFAULT '[]'::jsonb
      )
    `
      // Migrate tables created before send-count tracking was added.
      .then(() => s`ALTER TABLE homeowners ADD COLUMN IF NOT EXISTS first_emailed_at timestamptz`)
      .then(() => s`ALTER TABLE homeowners ADD COLUMN IF NOT EXISTS email_count int NOT NULL DEFAULT 0`)
      // Consent / DNC (nullable: NULL = unknown, honored as an existing relationship).
      .then(() => s`ALTER TABLE homeowners ADD COLUMN IF NOT EXISTS email_consent boolean`)
      .then(() => s`ALTER TABLE homeowners ADD COLUMN IF NOT EXISTS call_text_consent boolean`)
      .then(() => s`ALTER TABLE homeowners ADD COLUMN IF NOT EXISTS dnc boolean`)
      // Every Follow Up Boss street, so daily reports can match a later address.
      .then(() => s`ALTER TABLE homeowners ADD COLUMN IF NOT EXISTS addresses jsonb NOT NULL DEFAULT '[]'::jsonb`)
      // Permanently-deleted contacts: the FUB import skips any token listed here,
      // so a hard delete is not undone by the next sync.
      .then(
        () => s`CREATE TABLE IF NOT EXISTS homeowner_blocklist (
          token text PRIMARY KEY,
          email text,
          fub_person_id text,
          reason text,
          created_at timestamptz NOT NULL DEFAULT now()
        )`,
      )
      // One hot-engagement task claim per homeowner. The row is the dedupe
      // lock: a repeat dashboard view inside the cooldown does not create
      // another Follow Up Boss task.
      .then(
        () => s`CREATE TABLE IF NOT EXISTS homeowner_engagement_tasks (
          token text PRIMARY KEY,
          claimed_at timestamptz NOT NULL DEFAULT now()
        )`,
      )
      // Who received the latest task for this homeowner. Null until the
      // Follow Up Boss write succeeds. Cleared again when a new claim wins.
      .then(() => s`ALTER TABLE homeowner_engagement_tasks ADD COLUMN IF NOT EXISTS assigned_user_id integer`)
      // One row. Each pond/unassigned task increments seq and takes that slot.
      .then(
        () => s`CREATE TABLE IF NOT EXISTS homeowner_engagement_rotation (
          id integer PRIMARY KEY,
          seq bigint NOT NULL DEFAULT 0
        )`,
      )
      // Separate row so home-value alerts do not consume task-rotation slots.
      .then(
        () => s`CREATE TABLE IF NOT EXISTS homeowner_alert_rotation (
          id integer PRIMARY KEY,
          seq bigint NOT NULL DEFAULT 0
        )`,
      )
      // Update Home Details tasks. Not the alert ring and not the task ring.
      .then(
        () => s`CREATE TABLE IF NOT EXISTS homeowner_details_rotation (
          id integer PRIMARY KEY,
          seq bigint NOT NULL DEFAULT 0
        )`,
      )
      .then(() => undefined);
  }
  return ready;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
function parseAddresses(raw: unknown, fallback: HomeownerAddress): HomeownerAddress[] {
  const out: HomeownerAddress[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const street = String((item as { street?: unknown }).street ?? "").trim();
      if (!street) continue;
      const row = item as { city?: unknown; state?: unknown; zip?: unknown };
      out.push({
        street,
        city: String(row.city ?? "").trim(),
        state: String(row.state ?? "").trim(),
        zip: storedZip(String(row.zip ?? "")),
      });
    }
  }
  if (out.length) return out;
  return fallback.street ? [fallback] : [];
}

function rowToHomeowner(r: any): Homeowner {
  const address = String(r.address ?? "");
  const city = String(r.city ?? "");
  const state = String(r.state ?? "");
  const zip = storedZip(r.zip);
  return {
    id: r.id,
    token: r.token,
    firstName: r.first_name,
    lastName: r.last_name,
    email: r.email,
    phone: r.phone ?? undefined,
    address,
    city,
    state,
    zip,
    addresses: parseAddresses(r.addresses, { street: address, city, state, zip }),
    beds: r.beds ?? undefined,
    baths: r.baths != null ? Number(r.baths) : undefined,
    sqft: r.sqft ?? undefined,
    subscribed: r.subscribed,
    source: r.source,
    fubPersonId: r.fub_person_id ?? undefined,
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
    lastEmailedAt: r.last_emailed_at ? new Date(r.last_emailed_at).toISOString() : undefined,
    firstEmailedAt: r.first_emailed_at ? new Date(r.first_emailed_at).toISOString() : undefined,
    emailCount: r.email_count != null ? Number(r.email_count) : 0,
    emailConsent: r.email_consent ?? undefined,
    callTextConsent: r.call_text_consent ?? undefined,
    dnc: r.dnc ?? undefined,
    estimates: (r.estimates ?? []) as EstimatePoint[],
    views: (r.views ?? []) as string[],
  };
}

function rowToIdentity(r: any): HomeownerIdentity {
  return {
    token: r.token,
    firstName: r.first_name,
    lastName: r.last_name,
    email: r.email,
    phone: r.phone ?? undefined,
    address: r.address,
    city: r.city,
    state: r.state,
    zip: storedZip(r.zip),
    fubPersonId: r.fub_person_id ?? undefined,
    subscribed: !!r.subscribed,
    views: (r.views ?? []) as string[],
  };
}
/* eslint-enable @typescript-eslint/no-explicit-any */

export const postgresStore: HomeownerStore = {
  async getByToken(token) {
    await ensureSchema();
    const rows = await sql()`SELECT * FROM homeowners WHERE token = ${token} LIMIT 1`;
    return rows.length ? rowToHomeowner(rows[0]) : null;
  },

  async list(limit) {
    await ensureSchema();
    const rows = limit
      ? await sql()`SELECT * FROM homeowners ORDER BY updated_at DESC LIMIT ${limit}`
      : await sql()`SELECT * FROM homeowners ORDER BY updated_at DESC`;
    return rows.map(rowToHomeowner);
  },

  async listMatchRows() {
    await ensureSchema();
    const pageSize = 2000;
    const out: HomeownerMatchRow[] = [];
    for (let offset = 0; ; offset += pageSize) {
      const rows = await sql()`
        SELECT token, first_name, last_name, email, phone, address, city, state, zip, fub_person_id, addresses
        FROM homeowners
        ORDER BY token
        LIMIT ${pageSize} OFFSET ${offset}
      `;
      for (const r of rows) {
        const address = String(r.address ?? "");
        const city = String(r.city ?? "");
        const state = String(r.state ?? "");
        const zip = storedZip(r.zip as string);
        out.push({
          token: String(r.token ?? ""),
          firstName: String(r.first_name ?? ""),
          lastName: String(r.last_name ?? ""),
          email: String(r.email ?? ""),
          phone: r.phone ? String(r.phone) : undefined,
          fubPersonId: r.fub_person_id ? String(r.fub_person_id) : undefined,
          address,
          city,
          state,
          zip,
          addresses: parseAddresses(r.addresses, { street: address, city, state, zip }),
        });
      }
      if (rows.length < pageSize) break;
    }
    return out;
  },
  async count() {
    await ensureSchema();
    const rows = await sql()`SELECT count(*)::int AS n FROM homeowners`;
    return (rows[0]?.n as number) ?? 0;
  },

  async pipelineStats(intervalDays) {
    await ensureSchema();
    // Light columns only (no estimates/views JSONB) so this stays cheap even
    // across the whole table; eligibility is then applied with the real rule.
    const rows = await sql()`SELECT email, state, zip, subscribed, last_emailed_at FROM homeowners`;
    return computePipelineStats(
      rows.map((r) => ({
        email: r.email as string,
        state: r.state as string,
        zip: storedZip(r.zip as string),
        subscribed: r.subscribed as boolean,
        lastEmailedAt: r.last_emailed_at ? new Date(r.last_emailed_at).toISOString() : null,
      })),
      intervalDays,
    );
  },

  async listDueForEmail(intervalDays, limit) {
    await ensureSchema();
    // Push the obvious eligibility filters (NV ZIP, non-placeholder email) and
    // an engaged-first ordering into SQL, and cap with LIMIT so a warm-up run
    // doesn't load all ~22k eligible rows to send 50. The ZIP predicate is
    // normalizeZip (first 5 digits) then ^89xxx, matching isEligible(). That
    // in-app check in the digest is still the final gate.
    const rows =
      limit && limit > 0
        ? await sql()`
            SELECT * FROM homeowners
            WHERE subscribed = true
              AND (last_emailed_at IS NULL OR last_emailed_at < now() - (${intervalDays} * interval '1 day'))
              AND substring(regexp_replace(coalesce(zip, ''), '[^0-9]', '', 'g') from 1 for 5) ~ '^89[0-9]{3}$'
              AND email LIKE '%@%.%'
              AND email NOT LIKE 'noemail-%'
              AND email NOT LIKE '%@notvalidemail.com'
              AND (email_consent IS DISTINCT FROM false)
            ORDER BY (jsonb_array_length(COALESCE(views, '[]'::jsonb)) > 0) DESC, updated_at DESC
            LIMIT ${limit}
          `
        : await sql()`
            SELECT * FROM homeowners
            WHERE subscribed = true
              AND (last_emailed_at IS NULL OR last_emailed_at < now() - (${intervalDays} * interval '1 day'))
              AND substring(regexp_replace(coalesce(zip, ''), '[^0-9]', '', 'g') from 1 for 5) ~ '^89[0-9]{3}$'
              AND email LIKE '%@%.%'
              AND email NOT LIKE 'noemail-%'
              AND email NOT LIKE '%@notvalidemail.com'
              AND (email_consent IS DISTINCT FROM false)
            ORDER BY (jsonb_array_length(COALESCE(views, '[]'::jsonb)) > 0) DESC, updated_at DESC
          `;
    return rows.map(rowToHomeowner);
  },

  async listNeedingValue(limit) {
    await ensureSchema();
    const rows =
      limit && limit > 0
        ? await sql()`
            SELECT * FROM homeowners
            WHERE jsonb_array_length(COALESCE(estimates, '[]'::jsonb)) = 0
              AND substring(regexp_replace(coalesce(zip, ''), '[^0-9]', '', 'g') from 1 for 5) ~ '^89[0-9]{3}$'
              AND email LIKE '%@%.%'
              AND email NOT LIKE 'noemail-%'
              AND email NOT LIKE '%@notvalidemail.com'
            ORDER BY updated_at DESC
            LIMIT ${limit}
          `
        : await sql()`
            SELECT * FROM homeowners
            WHERE jsonb_array_length(COALESCE(estimates, '[]'::jsonb)) = 0
              AND substring(regexp_replace(coalesce(zip, ''), '[^0-9]', '', 'g') from 1 for 5) ~ '^89[0-9]{3}$'
              AND email LIKE '%@%.%'
              AND email NOT LIKE 'noemail-%'
              AND email NOT LIKE '%@notvalidemail.com'
            ORDER BY updated_at DESC
          `;
    return rows.map(rowToHomeowner);
  },

  async countNeedingValue() {
    await ensureSchema();
    const rows = await sql()`
      SELECT count(*)::int AS n FROM homeowners
      WHERE jsonb_array_length(COALESCE(estimates, '[]'::jsonb)) = 0
        AND substring(regexp_replace(coalesce(zip, ''), '[^0-9]', '', 'g') from 1 for 5) ~ '^89[0-9]{3}$'
        AND email LIKE '%@%.%'
        AND email NOT LIKE 'noemail-%'
        AND email NOT LIKE '%@notvalidemail.com'
    `;
    return (rows[0]?.n as number) ?? 0;
  },

  async upsert(h) {
    await ensureSchema();
    await sql()`
      INSERT INTO homeowners (
        id, token, first_name, last_name, email, phone, address, city, state, zip,
        beds, baths, sqft, subscribed, source, fub_person_id, created_at, updated_at,
        last_emailed_at, email_consent, call_text_consent, dnc, addresses, estimates, views
      ) VALUES (
        ${h.id}, ${h.token}, ${h.firstName}, ${h.lastName}, ${h.email}, ${h.phone ?? null},
        ${h.address}, ${h.city}, ${h.state}, ${storedZip(h.zip)}, ${h.beds ?? null}, ${h.baths ?? null},
        ${h.sqft ?? null}, ${h.subscribed}, ${h.source}, ${h.fubPersonId ?? null},
        ${h.createdAt}, now(), ${h.lastEmailedAt ?? null},
        ${h.emailConsent ?? null}, ${h.callTextConsent ?? null}, ${h.dnc ?? null},
        ${sql().json(h.addresses ?? [])}, ${sql().json(h.estimates)}, ${sql().json(h.views)}
      )
      ON CONFLICT (token) DO UPDATE SET
        first_name = EXCLUDED.first_name, last_name = EXCLUDED.last_name,
        email = EXCLUDED.email, phone = EXCLUDED.phone, address = EXCLUDED.address,
        city = EXCLUDED.city, state = EXCLUDED.state, zip = EXCLUDED.zip,
        beds = EXCLUDED.beds, baths = EXCLUDED.baths, sqft = EXCLUDED.sqft,
        source = EXCLUDED.source, fub_person_id = EXCLUDED.fub_person_id, updated_at = now(),
        -- never let a blank form submission erase a consent we already captured
        email_consent = COALESCE(EXCLUDED.email_consent, homeowners.email_consent),
        call_text_consent = COALESCE(EXCLUDED.call_text_consent, homeowners.call_text_consent),
        dnc = COALESCE(EXCLUDED.dnc, homeowners.dnc),
        addresses = CASE
          WHEN jsonb_array_length(COALESCE(EXCLUDED.addresses, '[]'::jsonb)) > 0 THEN EXCLUDED.addresses
          ELSE homeowners.addresses
        END
    `;
    const saved = await this.getByToken(h.token);
    return saved ?? h;
  },

  async upsertContacts(records) {
    if (records.length === 0) return;
    await ensureSchema();
    const s = sql();
    // Skip permanently-deleted contacts so the FUB import never re-creates them.
    const blockedRows = await s`SELECT token FROM homeowner_blocklist WHERE token = ANY(${records.map((r) => r.token)})`;
    const blocked = new Set(blockedRows.map((r) => r.token as string));
    // Per-row insert (no read-back) preserving estimates/views on conflict —
    // the bulk import path. New rows get empty history. Subscription is
    // one-way: incoming subscribed=false unsubscribes; true never re-subscribes.
    for (const h of records) {
      if (blocked.has(h.token)) continue;
      await s`
        INSERT INTO homeowners (
          id, token, first_name, last_name, email, phone, address, city, state, zip,
          beds, baths, sqft, subscribed, source, fub_person_id, created_at, updated_at,
          addresses, estimates, views
        ) VALUES (
          ${h.id}, ${h.token}, ${h.firstName}, ${h.lastName}, ${h.email}, ${h.phone ?? null},
          ${h.address}, ${h.city}, ${h.state}, ${storedZip(h.zip)}, ${h.beds ?? null}, ${h.baths ?? null},
          ${h.sqft ?? null}, ${h.subscribed}, ${h.source}, ${h.fubPersonId ?? null},
          ${h.createdAt}, now(), ${s.json(h.addresses ?? [])}, '[]'::jsonb, '[]'::jsonb
        )
        ON CONFLICT (token) DO UPDATE SET
          first_name = EXCLUDED.first_name, last_name = EXCLUDED.last_name,
          email = EXCLUDED.email, phone = EXCLUDED.phone, address = EXCLUDED.address,
          city = EXCLUDED.city, state = EXCLUDED.state, zip = EXCLUDED.zip,
          beds = EXCLUDED.beds, baths = EXCLUDED.baths, sqft = EXCLUDED.sqft,
          source = EXCLUDED.source, fub_person_id = EXCLUDED.fub_person_id, updated_at = now(),
          subscribed = CASE WHEN EXCLUDED.subscribed = false THEN false ELSE homeowners.subscribed END,
          addresses = CASE
            WHEN jsonb_array_length(COALESCE(EXCLUDED.addresses, '[]'::jsonb)) > 0 THEN EXCLUDED.addresses
            ELSE homeowners.addresses
          END
      `;
    }
  },

  async recordView(token, at) {
    await ensureSchema();
    const ts = at ?? new Date().toISOString();
    await sql()`
      UPDATE homeowners
      SET views = COALESCE(views, '[]'::jsonb) || ${sql().json([ts])}
      WHERE token = ${token}
    `;
  },

  async addEstimate(token, point) {
    await ensureSchema();
    await sql()`
      UPDATE homeowners
      SET estimates = COALESCE(estimates, '[]'::jsonb) || ${sql().json([point])},
          updated_at = now()
      WHERE token = ${token}
    `;
  },

  async updateFacts(token, facts) {
    await ensureSchema();
    // COALESCE so we only overwrite a column when a real value is provided.
    await sql()`
      UPDATE homeowners SET
        beds = COALESCE(${facts.beds != null && facts.beds > 0 ? facts.beds : null}, beds),
        baths = COALESCE(${facts.baths != null && facts.baths > 0 ? facts.baths : null}, baths),
        sqft = COALESCE(${facts.sqft != null && facts.sqft > 0 ? facts.sqft : null}, sqft),
        updated_at = now()
      WHERE token = ${token}
    `;
  },

  async markEmailed(token, at) {
    await ensureSchema();
    const when = at ?? new Date().toISOString();
    await sql()`
      UPDATE homeowners
      SET last_emailed_at = ${when},
          first_emailed_at = COALESCE(first_emailed_at, ${when}),
          email_count = COALESCE(email_count, 0) + 1
      WHERE token = ${token}
    `;
  },

  async unsubscribe(token) {
    await ensureSchema();
    await sql()`UPDATE homeowners SET subscribed = false WHERE token = ${token}`;
  },

  async suppressByEmail(email) {
    await ensureSchema();
    const want = email.trim().toLowerCase();
    if (!want) return { matched: 0 };
    // Only flip rows still subscribed, and RETURNING the changed rows gives an
    // accurate "newly suppressed" count (idempotent across repeated webhooks).
    const rows = await sql()`
      UPDATE homeowners SET subscribed = false, updated_at = now()
      WHERE lower(email) = ${want} AND subscribed = true
      RETURNING token`;
    return { matched: rows.length };
  },

  async resubscribe(token) {
    await ensureSchema();
    await sql()`UPDATE homeowners SET subscribed = true, updated_at = now() WHERE token = ${token}`;
  },

  async deleteAndBlock(token) {
    await ensureSchema();
    const s = sql();
    // Record identity on the block-list (so the FUB import skips this token for
    // good), then delete the row. Order matters: block first, then remove.
    const rows = await s`SELECT email, fub_person_id FROM homeowners WHERE token = ${token} LIMIT 1`;
    await s`
      INSERT INTO homeowner_blocklist (token, email, fub_person_id, reason)
      VALUES (${token}, ${(rows[0]?.email as string) ?? null}, ${(rows[0]?.fub_person_id as string) ?? null}, 'admin-delete')
      ON CONFLICT (token) DO NOTHING`;
    const del = await s`DELETE FROM homeowners WHERE token = ${token} RETURNING token`;
    return { deleted: del.length > 0 };
  },

  async markDnc(phones, opts) {
    await ensureSchema();
    const list = phones.filter((p) => p && p.length === 10);
    if (list.length === 0) return { matched: 0, applied: 0 };
    // Match on the last 10 digits of the stored phone (strip formatting in SQL).
    if (opts?.apply) {
      const rows = await sql()`
        UPDATE homeowners SET dnc = true, updated_at = now()
        WHERE right(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g'), 10) = ANY(${list})
        RETURNING token`;
      return { matched: rows.length, applied: rows.length };
    }
    const rows = await sql()`
      SELECT count(*)::int AS n FROM homeowners
      WHERE right(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g'), 10) = ANY(${list})`;
    return { matched: (rows[0]?.n as number) ?? 0, applied: 0 };
  },

  async claimSellerSend(limit) {
    await ensureSchema();
    await sql()`CREATE TABLE IF NOT EXISTS seller_send_counts (day text PRIMARY KEY, n int NOT NULL DEFAULT 0)`;
    // Single atomic statement: the WHERE on the conflict branch means no row is
    // returned once the day's budget is spent, even under concurrent requests.
    const rows = await sql()`
      INSERT INTO seller_send_counts (day, n) VALUES (${pacificDay()}, 1)
      ON CONFLICT (day) DO UPDATE SET n = seller_send_counts.n + 1
      WHERE seller_send_counts.n < ${limit}
      RETURNING n`;
    return rows.length > 0;
  },

  async claimSellerPerson(personId) {
    await ensureSchema();
    await sql()`CREATE TABLE IF NOT EXISTS seller_report_sent (person_id text PRIMARY KEY, claimed_at timestamptz NOT NULL DEFAULT now())`;
    // PRIMARY KEY + DO NOTHING: exactly one concurrent caller gets a row back.
    const rows = await sql()`
      INSERT INTO seller_report_sent (person_id) VALUES (${personId})
      ON CONFLICT (person_id) DO NOTHING
      RETURNING person_id`;
    return rows.length > 0;
  },

  async releaseSellerPerson(personId) {
    await ensureSchema();
    await sql()`DELETE FROM seller_report_sent WHERE person_id = ${personId}`;
  },

  async sellerBacklogSentToday() {
    await ensureSchema();
    await sql()`CREATE TABLE IF NOT EXISTS seller_backlog_counts (day text PRIMARY KEY, n int NOT NULL DEFAULT 0)`;
    const rows = await sql()`SELECT n FROM seller_backlog_counts WHERE day = ${pacificDay()}`;
    return (rows[0]?.n as number) ?? 0;
  },

  async claimSellerBacklogSend(limit) {
    await ensureSchema();
    await sql()`CREATE TABLE IF NOT EXISTS seller_backlog_counts (day text PRIMARY KEY, n int NOT NULL DEFAULT 0)`;
    const rows = await sql()`
      INSERT INTO seller_backlog_counts (day, n) VALUES (${pacificDay()}, 1)
      ON CONFLICT (day) DO UPDATE SET n = seller_backlog_counts.n + 1
      WHERE seller_backlog_counts.n < ${limit}
      RETURNING n`;
    return rows.length > 0;
  },

  async releaseSellerBacklogSend() {
    await ensureSchema();
    await sql()`UPDATE seller_backlog_counts SET n = GREATEST(n - 1, 0) WHERE day = ${pacificDay()}`;
  },

  async recordEmailSignal(kind) {
    await ensureSchema();
    await sql()`CREATE TABLE IF NOT EXISTS email_signal_counts (
      day text NOT NULL,
      kind text NOT NULL,
      n int NOT NULL DEFAULT 0,
      PRIMARY KEY (day, kind)
    )`;
    await sql()`
      INSERT INTO email_signal_counts (day, kind, n) VALUES (${pacificDay()}, ${kind}, 1)
      ON CONFLICT (day, kind) DO UPDATE SET n = email_signal_counts.n + 1`;
  },

  async emailSignalWindow(days) {
    await ensureSchema();
    await sql()`CREATE TABLE IF NOT EXISTS email_signal_counts (
      day text NOT NULL,
      kind text NOT NULL,
      n int NOT NULL DEFAULT 0,
      PRIMARY KEY (day, kind)
    )`;
    const windowDays = Number.isFinite(days) && days > 0 ? Math.trunc(days) : 7;
    const cutoff = pacificDay(new Date(Date.now() - (windowDays - 1) * 86_400_000));
    const rows = await sql()`
      SELECT kind, COALESCE(SUM(n), 0)::int AS n
      FROM email_signal_counts
      WHERE day >= ${cutoff}
      GROUP BY kind`;
    const out = { sent: 0, bounces: 0, complaints: 0 };
    for (const row of rows) {
      const n = Number(row.n) || 0;
      if (row.kind === "sent") out.sent = n;
      else if (row.kind === "bounce") out.bounces = n;
      else if (row.kind === "complaint") out.complaints = n;
    }
    return out;
  },

  async releaseSellerSend() {
    await ensureSchema();
    await sql()`UPDATE seller_send_counts SET n = GREATEST(n - 1, 0) WHERE day = ${pacificDay()}`;
  },

  async claimEngagementTask(token, cooldownDays) {
    await ensureSchema();
    const days = Number.isFinite(cooldownDays) && cooldownDays > 0 ? cooldownDays : 14;
    const cutoff = new Date(Date.now() - days * 86_400_000);
    // Insert wins the first claim. A later view updates the timestamp only
    // after the cooldown, and only one concurrent caller gets a RETURNING row.
    const rows = await sql()`
      INSERT INTO homeowner_engagement_tasks (token, claimed_at, assigned_user_id)
      VALUES (${token}, now(), NULL)
      ON CONFLICT (token) DO UPDATE
        SET claimed_at = now(),
            assigned_user_id = NULL
        WHERE homeowner_engagement_tasks.claimed_at < ${cutoff}
      RETURNING token`;
    return rows.length > 0;
  },

  async releaseEngagementTask(token) {
    await ensureSchema();
    await sql()`DELETE FROM homeowner_engagement_tasks WHERE token = ${token}`;
  },

  async nextEngagementPondUser(userIds) {
    await ensureSchema();
    if (!userIds.length) return null;
    // One statement, one row: concurrent callers serialize on the conflict
    // update and each receive a distinct seq. The first slot is index 0.
    const rows = await sql()`
      INSERT INTO homeowner_engagement_rotation (id, seq)
      VALUES (1, 1)
      ON CONFLICT (id) DO UPDATE
      SET seq = homeowner_engagement_rotation.seq + 1
      RETURNING seq`;
    const seq = Number(rows[0]?.seq);
    if (!Number.isFinite(seq) || seq < 1) return null;
    return pondUserAt(userIds, seq - 1);
  },

  async nextAlertPondUser(userIds) {
    await ensureSchema();
    if (!userIds.length) return null;
    const rows = await sql()`
      INSERT INTO homeowner_alert_rotation (id, seq)
      VALUES (1, 1)
      ON CONFLICT (id) DO UPDATE
      SET seq = homeowner_alert_rotation.seq + 1
      RETURNING seq`;
    const seq = Number(rows[0]?.seq);
    if (!Number.isFinite(seq) || seq < 1) return null;
    return pondUserAt(userIds, seq - 1);
  },

  async nextDetailsPondUser(userIds) {
    await ensureSchema();
    if (!userIds.length) return null;
    const rows = await sql()`
      INSERT INTO homeowner_details_rotation (id, seq)
      VALUES (1, 1)
      ON CONFLICT (id) DO UPDATE
      SET seq = homeowner_details_rotation.seq + 1
      RETURNING seq`;
    const seq = Number(rows[0]?.seq);
    if (!Number.isFinite(seq) || seq < 1) return null;
    return pondUserAt(userIds, seq - 1);
  },

  async recordEngagementTaskAssignee(token, userId) {
    await ensureSchema();
    if (!token || !Number.isInteger(userId) || userId <= 0) return;
    await sql()`
      UPDATE homeowner_engagement_tasks
      SET assigned_user_id = ${userId}
      WHERE token = ${token}`;
  },

  async matchHomeowner(keys) {
    await ensureSchema();
    if (keys.token) {
      const rows = await sql()`
        SELECT token, first_name, last_name, email, phone, address, city, state, zip, fub_person_id, subscribed, views
        FROM homeowners WHERE token = ${keys.token} LIMIT 1`;
      if (rows.length) return rowToIdentity(rows[0]);
    }
    if (keys.fubPersonId?.trim()) {
      const rows = await sql()`
        SELECT token, first_name, last_name, email, phone, address, city, state, zip, fub_person_id, subscribed, views
        FROM homeowners WHERE fub_person_id = ${keys.fubPersonId.trim()}
        ORDER BY subscribed DESC, updated_at DESC LIMIT 1`;
      if (rows.length) return rowToIdentity(rows[0]);
    }
    const email = keys.email?.trim().toLowerCase();
    if (email) {
      const rows = await sql()`
        SELECT token, first_name, last_name, email, phone, address, city, state, zip, fub_person_id, subscribed, views
        FROM homeowners WHERE lower(email) = ${email}
        ORDER BY subscribed DESC, updated_at DESC LIMIT 1`;
      if (rows.length) return rowToIdentity(rows[0]);
    }
    return null;
  },

  async listSubscribedViewersSince(sinceIso) {
    await ensureSchema();
    const day = sinceIso.slice(0, 10);
    const rows = await sql()`
      SELECT token, first_name, last_name, email, phone, address, city, state, zip, fub_person_id, subscribed, views
      FROM homeowners
      WHERE subscribed = true
        AND EXISTS (
          SELECT 1 FROM jsonb_array_elements_text(COALESCE(views, '[]'::jsonb)) AS elem
          WHERE left(elem, 10) >= ${day}
        )`;
    return rows.map(rowToIdentity);
  },
};
