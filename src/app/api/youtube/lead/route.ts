import { NextResponse } from "next/server";
import { submitYoutubeLead, type YoutubeLeadBody } from "@/lib/youtube/lead";
import { youtubeErrors } from "@/content/youtubeRelocation";

export const runtime = "nodejs";

/**
 * Intake for the YouTube relocation page. Posts one Follow Up Boss event
 * with source "YouTube" and no assignee, then emails both relocation guides.
 * A honeypot hit looks like success and writes nothing. A CRM failure is a
 * 502 so the page does not show a thank-you for a lead that was not saved.
 * An email failure does not.
 */
export async function POST(req: Request) {
  let body: YoutubeLeadBody;
  try {
    body = (await req.json()) as YoutubeLeadBody;
  } catch {
    return NextResponse.json({ ok: false, error: youtubeErrors.invalid }, { status: 400 });
  }

  const result = await submitYoutubeLead(body);
  if (!result.ok) {
    return NextResponse.json({ ok: false, error: result.error }, { status: result.status });
  }
  return NextResponse.json({ ok: true });
}
