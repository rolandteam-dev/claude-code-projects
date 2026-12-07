import { NextResponse } from "next/server";
import { cronAuthorized } from "@/lib/fubSourceFix/auth";
import { isDryRun } from "@/lib/fubSourceFix/match";
import { scanRecent } from "@/lib/fubSourceFix/run";

export const runtime = "nodejs";
export const maxDuration = 60;
export const dynamic = "force-dynamic";

/**
 * Safety net for the YouTube source fix. Every 5 minutes, scan people created
 * in the last 30 minutes (`sort=-created`, 100 per page) and apply the same
 * AgentLoft → YouTube check as the webhook. Catches the FUB pixel, which can
 * land about a minute after the person is created and backdated.
 *
 * Auth: CRON_SECRET as `Authorization: Bearer` (what Vercel Cron sends) or
 * `?secret=`. Refuses everything when CRON_SECRET is unset.
 *
 * Writes nothing unless FUB_SOURCE_FIX_DRY_RUN is explicitly turned off.
 * Logs person ids only for leads that would change or did change.
 */
export async function GET(req: Request) {
  const params = new URL(req.url).searchParams;
  if (!cronAuthorized(req.headers.get("authorization"), params.get("secret"), process.env.CRON_SECRET)) {
    return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }

  const apiKey = process.env.FUB_API_KEY?.trim() ?? "";
  if (!apiKey) {
    console.error("fub-source-fix: FUB_API_KEY is not set");
    return NextResponse.json({ ok: false, error: "FUB_API_KEY not set" });
  }

  const dry = isDryRun();
  try {
    const summary = await scanRecent({ apiKey, dry });
    console.log(
      `fub-source-fix: cron scanned=${summary.scanned} updated=${summary.updated} wouldUpdate=${summary.wouldUpdate} noSignal=${summary.noSignal} errors=${summary.errors} dryRun=${summary.dryRun} truncated=${summary.truncated}`,
    );
    return NextResponse.json({ ok: true, ...summary });
  } catch (e) {
    console.error("fub-source-fix: cron failed", e instanceof Error ? e.message : "error");
    return NextResponse.json({ ok: false, error: "scan failed" }, { status: 500 });
  }
}
