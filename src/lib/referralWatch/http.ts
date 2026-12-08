/**
 * POST/GET /api/referral-watch/alerts.
 * Bearer REFERRAL_WATCH_INGEST_TOKEN. Every request is rejected when the
 * token is unset (503), including a request that sends some other secret.
 */
import { AlertInputError, alertDedupeKey, applyUpsert, parseAlertBody, type StoredAlert } from "./model";

export type AlertStore = {
  getByKey(dedupeKey: string): Promise<StoredAlert | null>;
  save(row: StoredAlert): Promise<void>;
  listOpen(): Promise<StoredAlert[]>;
};

export function ingestToken(env: NodeJS.ProcessEnv = process.env): string {
  return (env.REFERRAL_WATCH_INGEST_TOKEN || "").trim();
}

export function referralIngestAuth(
  req: Request,
  env: NodeJS.ProcessEnv = process.env,
): { ok: true } | { ok: false; status: 401 | 503; error: string } {
  const expected = ingestToken(env);
  if (!expected) return { ok: false, status: 503, error: "ingest token not configured" };
  const header = req.headers.get("authorization") || "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match || match[1].trim() !== expected) return { ok: false, status: 401, error: "unauthorized" };
  return { ok: true };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export function toPublicAlert(row: StoredAlert) {
  return {
    dedupeKey: row.dedupeKey,
    agentName: row.agentName,
    address: row.address,
    city: row.city,
    zip: row.zip,
    mlsId: row.mlsId,
    side: row.side,
    closeDate: row.closeDate,
    clientName: row.clientName,
    fubPersonId: row.fubPersonId,
    fubName: row.fubName,
    fubSource: row.fubSource,
    confidence: row.confidence,
    evidence: row.evidence,
    notes: row.notes,
    status: row.status,
    emailedAt: row.emailedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export async function referralAlertsRequest(
  req: Request,
  deps: { store: AlertStore; env?: NodeJS.ProcessEnv; now?: () => string },
): Promise<Response> {
  const auth = referralIngestAuth(req, deps.env);
  if (!auth.ok) return json({ ok: false, error: auth.error }, auth.status);

  if (req.method === "GET") {
    try {
      const alerts = await deps.store.listOpen();
      return json({ ok: true, count: alerts.length, alerts: alerts.map(toPublicAlert) });
    } catch {
      return json({ ok: false, error: "store unavailable" }, 503);
    }
  }

  if (req.method !== "POST") return json({ ok: false, error: "method not allowed" }, 405);

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json({ ok: false, error: "invalid JSON" }, 400);
  }

  let inputs;
  try {
    inputs = parseAlertBody(body);
  } catch (error) {
    const message = error instanceof AlertInputError ? error.message : "invalid alert";
    return json({ ok: false, error: message }, 400);
  }

  const now = (deps.now ?? (() => new Date().toISOString()))();
  const results: Array<{ dedupeKey: string; status: string; created: boolean }> = [];
  try {
    for (const input of inputs) {
      const key = alertDedupeKey(input);
      const existing = await deps.store.getByKey(key);
      const row = applyUpsert(existing, input, now);
      await deps.store.save(row);
      results.push({ dedupeKey: key, status: row.status, created: !existing });
    }
  } catch {
    return json({ ok: false, error: "store unavailable" }, 503);
  }
  return json({ ok: true, upserted: results.length, results });
}
