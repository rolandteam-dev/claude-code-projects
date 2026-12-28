import { renderPreview } from "@/lib/ruuster/preview";
import { fallbackCriteria } from "@/lib/ruuster/criteria";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Render a sample HomeAlerts email. Sends nothing.
 * /api/admin/ruuster-preview?key=ADMIN_TOKEN
 * Add &format=text for the plain-text part.
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const admin = process.env.ADMIN_TOKEN;
  if (!admin || url.searchParams.get("key") !== admin) {
    return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }
  const preview = await renderPreview({
    firstName: url.searchParams.get("first") ?? "Alex",
    criteria: fallbackCriteria(),
  });
  if ("error" in preview) return Response.json({ ok: false, error: preview.error }, { status: 400 });
  if (url.searchParams.get("format") === "text") {
    return new Response(preview.rendered.text, { headers: { "content-type": "text/plain; charset=utf-8" } });
  }
  if (url.searchParams.get("format") === "json") {
    return Response.json({
      ok: true,
      subject: preview.rendered.subject,
      listingCount: preview.listings.length,
      criteria: preview.criteria,
    });
  }
  return new Response(preview.rendered.html, { headers: { "content-type": "text/html; charset=utf-8" } });
}
