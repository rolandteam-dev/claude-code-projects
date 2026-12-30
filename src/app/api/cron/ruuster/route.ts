import { NextResponse } from "next/server";
import { runRuusterSend } from "@/lib/ruuster/send";
import { readClientFromEnv } from "@/lib/ruuster/fub";

export const runtime = "nodejs";
export const maxDuration = 300;
export const dynamic = "force-dynamic";

/**
 * Daily HomeAlerts listing emails.
 *
 * Scheduled runs stay off unless RUUSTER_SEND_ENABLED is exactly "true".
 * Admin runs dry-run by default; add send=1 to mail, and the send flag must
 * still be on. Counts only — no addresses in the JSON.
 */
function authorizedAs(req: Request): "cron" | "admin" | null {
  const url = new URL(req.url);
  const secret = process.env.CRON_SECRET;
  if (secret && req.headers.get("authorization") === `Bearer ${secret}`) return "cron";
  const admin = process.env.ADMIN_TOKEN;
  if (admin && url.searchParams.get("key") === admin) return "admin";
  return null;
}

async function run(req: Request) {
  const via = authorizedAs(req);
  if (!via) return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  const url = new URL(req.url);
  const dryRun =
    url.searchParams.get("dryRun") === "1" ||
    (via === "admin" && url.searchParams.get("send") !== "1") ||
    (via === "cron" && process.env.RUUSTER_SEND_ENABLED !== "true");
  const limitRaw = Number(url.searchParams.get("limit") ?? "");
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(Math.trunc(limitRaw), 1000) : undefined;
  const report = await runRuusterSend({
    dryRun,
    limit,
    deps: { client: readClientFromEnv() },
  });
  return NextResponse.json(report);
}

export async function GET(req: Request) {
  return run(req);
}

export async function POST(req: Request) {
  return run(req);
}
