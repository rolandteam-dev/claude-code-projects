/**
 * Backward-compatible alias for listing emails already sent with /api/ruuster/go.
 * New HomeAlerts mail uses /api/home-alerts/go.
 */
import { homeAlertsGoGet, homeAlertsGoPost } from "@/lib/ruuster/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  return homeAlertsGoGet(req);
}

export async function POST(req: Request) {
  return homeAlertsGoPost(req);
}
