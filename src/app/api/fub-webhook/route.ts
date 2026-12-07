import { NextResponse, after } from "next/server";
import { extractPeopleCreatedIds, isDryRun, verifyFubSignature } from "@/lib/fubSourceFix/match";
import { fixPersonIds, summarize } from "@/lib/fubSourceFix/run";

export const runtime = "nodejs";
export const maxDuration = 60;
export const dynamic = "force-dynamic";

const MAX_IDS = 50;

/**
 * Follow Up Boss `peopleCreated` webhook.
 *
 * AgentLoft creates therolandteam.com leads with source TheRolandTeam.com, even
 * when the visitor came from a YouTube link. This handler checks the new
 * person's events and, when a YouTube utm (or, rarely, a pixel referrer) is
 * already there, adds the tag "Switch Source to YouTube". Follow Up Boss
 * ignores source on PUT, so a teammate changes the source by hand and then
 * removes the tag. The pixel often arrives a minute later; the cron at
 * /api/cron/fub-source-fix rechecks the last 30 minutes.
 *
 * FUB signs the raw body (FUB-Signature = HMAC-SHA256 of base64(body), key is
 * FUB_X_SYSTEM_KEY). We answer 200 before the Follow Up Boss work so the
 * delivery is not retried for being slow. Writes stay off until
 * FUB_SOURCE_FIX_DRY_RUN is explicitly disabled.
 *
 * Logs the person id only. No names, emails, or page URLs.
 */
export async function POST(req: Request) {
  const systemKey = process.env.FUB_X_SYSTEM_KEY?.trim() ?? "";
  if (!systemKey) {
    console.error("fub-source-fix: FUB_X_SYSTEM_KEY is not set");
    return NextResponse.json({ ok: false, error: "not_configured" }, { status: 503 });
  }

  const raw = await req.text();
  if (!verifyFubSignature(raw, req.headers.get("fub-signature"), systemKey)) {
    console.error("fub-source-fix: rejected signature");
    return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }

  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    return NextResponse.json({ ok: true, ignored: true });
  }

  const event =
    payload && typeof payload === "object" && "event" in payload
      ? String((payload as { event?: unknown }).event ?? "")
      : "";
  if (event !== "peopleCreated") {
    return NextResponse.json({ ok: true, ignored: true });
  }

  const ids = extractPeopleCreatedIds(payload).slice(0, MAX_IDS);
  const dry = isDryRun();
  const apiKey = process.env.FUB_API_KEY?.trim() ?? "";

  after(async () => {
    if (!apiKey) {
      console.error("fub-source-fix: FUB_API_KEY is not set");
      return;
    }
    try {
      const results = await fixPersonIds(ids, { apiKey, dry });
      const summary = summarize(results, dry);
      console.log(
        `fub-source-fix: webhook checked=${summary.checked} tagged=${summary.updated} wouldTag=${summary.wouldUpdate} noSignal=${summary.noSignal} errors=${summary.errors} dryRun=${summary.dryRun}`,
      );
    } catch (e) {
      console.error("fub-source-fix: webhook failed", e instanceof Error ? e.message : "error");
    }
  });

  return NextResponse.json({ ok: true, accepted: ids.length, dryRun: dry });
}

/** Health check. Registration does not send a signed body on GET. */
export async function GET() {
  return NextResponse.json({ ok: true });
}
