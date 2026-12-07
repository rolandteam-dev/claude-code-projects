import { NextResponse } from "next/server";
import { cronAuthorized } from "@/lib/fubSourceFix/auth";
import { isDryRun } from "@/lib/fubSourceFix/match";
import { scanRecent } from "@/lib/fubSourceFix/run";

export const runtime = "nodejs";
export const maxDuration = 60;
export const dynamic = "force-dynamic";

/**
 * Safety net for the YouTube tag. Every 5 minutes, scan people created in the
 * last 30 minutes (`sort=-created`, 100 per page) and apply the same AgentLoft
 * check as the webhook. A match adds "Switch Source to YouTube" and leaves the
 * source field alone. Catches the FUB pixel, which can land about a minute
 * after the person is created and backdated.
 *
 * Auth: CRON_SECRET as `Authorization: Bearer` (what Vercel Cron sends). A
 * `?secret=` query is ignored so the secret never lands in a URL log. Refuses
 * everything when CRON_SECRET is unset. 429s from Follow Up Boss wait for
 * Retry-After, then back off.
 *
 * Writes nothing unless FUB_SOURCE_FIX_DRY_RUN is explicitly turned off.
 * Logs person ids only for leads that would be tagged or were tagged.
 */
export async function GET(req: Request) {
  if (!cronAuthorized(req.headers.get("authorization"), process.env.CRON_SECRET)) {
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
      `fub-source-fix: cron scanned=${summary.scanned} tagged=${summary.updated} wouldTag=${summary.wouldUpdate} noSignal=${summary.noSignal} errors=${summary.errors} dryRun=${summary.dryRun} truncated=${summary.truncated}`,
    );
    return NextResponse.json({ ok: true, ...summary });
  } catch (e) {
    console.error("fub-source-fix: cron failed", e instanceof Error ? e.message : "error");
    return NextResponse.json({ ok: false, error: "scan failed" }, { status: 500 });
  }
}
