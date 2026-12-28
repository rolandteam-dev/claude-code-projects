import { homeAlertsGoGet, homeAlertsGoPost } from "@/lib/ruuster/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  return homeAlertsGoGet(req);
}

export async function POST(req: Request) {
  return homeAlertsGoPost(req);
}
