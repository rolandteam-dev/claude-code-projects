import { referralAlertsRequest, referralIngestAuth } from "@/lib/referralWatch/http";
import { referralAlertStore, referralStoreConfigured } from "@/lib/referralWatch/store";

export const runtime = "nodejs";

/**
 * Ingest and list Referral Watch findings.
 * Auth: Authorization: Bearer $REFERRAL_WATCH_INGEST_TOKEN.
 * Unset token rejects every request (503). No database is also 503, so an
 * empty list is never confused with "the store is not connected".
 * See docs/referral-watch.md.
 */
function unavailable(): Response {
  return Response.json({ ok: false, error: "store unavailable" }, { status: 503 });
}

async function handle(req: Request): Promise<Response> {
  if (!referralStoreConfigured()) {
    const auth = referralIngestAuth(req);
    if (!auth.ok) return Response.json({ ok: false, error: auth.error }, { status: auth.status });
    return unavailable();
  }
  return referralAlertsRequest(req, { store: referralAlertStore });
}

export async function GET(req: Request) {
  return handle(req);
}

export async function POST(req: Request) {
  return handle(req);
}
