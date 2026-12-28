/**
 * Backward-compatible alias for listing emails already sent with /api/ruuster/unsubscribe.
 * New HomeAlerts mail uses /api/home-alerts/unsubscribe.
 */
import { homeAlertsUnsubscribeGet, homeAlertsUnsubscribePost } from "@/lib/ruuster/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  return homeAlertsUnsubscribeGet(req);
}

/** RFC 8058 one-click unsubscribe. Must succeed without a confirmation step. */
export async function POST(req: Request) {
  return homeAlertsUnsubscribePost(req);
}
